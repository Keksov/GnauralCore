import { randomUUID } from "node:crypto"
import { closeSync, existsSync, openSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import {
  DEFAULT_PROJECT_FILE_NAME,
  DOCUMENTS_DIR_NAME,
  PROJECT_FILE_NAME,
  PROJECT_DISK_CONCURRENCY,
  PROJECTS_DIR_NAME,
  SerialQueues,
  TEMP_DIR_NAME,
  UNDO_FILE_NAME,
  UNDO_LOG_DIR_NAME,
  assertSameVolume,
  copyProjectsTree,
  mapRenameError,
  resolveProjectLogDir,
  createProjectFileData,
  createProjectStore,
  defaultUserDataRoot,
  isProjectStoreError,
  isSafeProjectId,
  normalizeSourcePath,
  projectDirName,
  projectSlug,
  readProjectFile,
  resolveProjectDir,
  writeProjectFile,
} from "./project-store"
import type { ProjectInfo, ProjectStoreDiskAccess } from "./project-store"
import { NONAME_TITLE, buildNonameTemplateXml } from "./noname-template"
import { SHADOW_FILE_NAME, readScheduleShadow, writeScheduleShadow } from "./schedule-shadow"
import { createVersionLogStore, type VersionLogStore } from "./version-log-store"
import type { GnauralScheduleData } from "./protocol"
import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"
import { extractVoiceBlock, serializeVoiceBlock } from "../ui/composables/gtrack-xml"
// QF3: правило «Создать папку» — то, с которым обязаны совпадать «Переименовать» и «Сохранить как».
import { localFolderNameProblem } from "./local-name-rule"
// QF3 (F-0071): НАСТОЯЩИЙ разбор отказа ручки клиентом — им проверяется, какими словами форма назовёт
// отказ забора (тот же приём, что gtrack-xml выше: клиентский модуль в серверном замке).
import { ProjectApiError, describeProjectApiFailure } from "../ui/project-api"
import { describeProjectNameFailure } from "../ui/composables/project-name-rules"
// QF13 (F-0085): тот же разбор отказа, которым клиент решает «повторять ли открытие как занятость».
import { describeWriteFailure } from "../ui/composables/write-retry"

const expectStoreError = async (aPromise: Promise<unknown>, aStatus: number): Promise<void> => {
  let caught: unknown = null
  try {
    await aPromise
  } catch (error) {
    caught = error
  }
  expect(isProjectStoreError(caught)).toBe(true)
  expect(isProjectStoreError(caught) ? caught.status : 0).toBe(aStatus)
}

const fixtureRoots: string[] = []
/** NP2.1: префикс параметризован ради корня данных с кириллицей — путь владельца на Windows
 *  запросто не-ASCII, и create/reset обязаны его пережить. */
const makeFixtureDir = async (aPrefix = "project-store-"): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), aPrefix))
  fixtureRoots.push(root)
  return root
}

afterEach(async () => {
  const { rm } = await import("node:fs/promises")
  await Promise.all(fixtureRoots.splice(0).map((aRoot) => rm(aRoot, { recursive: true, force: true }).catch(() => undefined)))
})

/** Держателя файла и тома различает только Windows; регистр имени не различают Windows и macOS (LMX-D17). */
const onWindows = process.platform === "win32"
const foldsCase = process.platform !== "linux"

const HASH8_SUFFIX = /-[0-9a-f]{8}$/

describe("project identity + folder layout (PR1.1 / PR-D2, PR-D3)", () => {
  test.if(foldsCase)("the same file in a different path case lands in the same project dir", () => {
    const path = join(tmpdir(), "kksc-id", "MySchedule.gnaural")
    expect(projectDirName(path.toUpperCase())).toBe(projectDirName(path.toLowerCase()))
    expect(projectDirName(path)).toMatch(HASH8_SUFFIX)
  })

  test("different directories with the same basename get different projects", () => {
    const first = join(tmpdir(), "kksc-a", "song.gnaural")
    const second = join(tmpdir(), "kksc-b", "song.gnaural")
    expect(projectDirName(first)).not.toBe(projectDirName(second))
    expect(projectDirName(first).startsWith("song-")).toBe(true)
  })

  test("slug keeps cyrillic, replaces forbidden/whitespace chars, strips the extension", () => {
    expect(projectSlug(join(tmpdir(), "Мой Файл (v2).gnaural"))).toBe("мой_файл_(v2)")
    expect(projectSlug(join(tmpdir(), 'a<B>c"D.gnaural'))).toBe("a_b_c_d")
  })

  test("slug caps the length at 40 chars", () => {
    const slug = projectSlug(join(tmpdir(), `${"x".repeat(60)}.gnaural`))
    expect(slug).toBe("x".repeat(40))
  })

  test("degenerate names fall back to a usable slug", () => {
    expect(projectSlug(join(tmpdir(), ".gnaural"))).toBe("gnaural")
    expect(projectSlug(join(tmpdir(), "___.gnaural"))).toBe("project")
  })

  test("resolveProjectDir puts the project under <root>/projects/<slug>-<hash8>", () => {
    const root = join(tmpdir(), "kksc-root")
    const source = join(tmpdir(), "presets", "Alpha.gnaural")
    const dir = resolveProjectDir(root, source)
    expect(dir).toBe(join(root, PROJECTS_DIR_NAME, projectDirName(source)))
    expect(dir).toMatch(HASH8_SUFFIX)
  })

  test("an empty path is rejected with a 400 ProjectStoreError", () => {
    let caught: unknown = null
    try {
      normalizeSourcePath("   ")
    } catch (error) {
      caught = error
    }
    expect(isProjectStoreError(caught)).toBe(true)
    expect(isProjectStoreError(caught) ? caught.status : 0).toBe(400)
  })
})

describe("project.scp.json storage (PR1.2 / PR-D4, PR-D7)", () => {
  const sampleSource = (aDir: string) => ({
    path: join(aDir, "Sample.gnaural"),
    sizeBytes: 123,
    modifiedAtMs: 456789,
  })

  test("write/read round-trip preserves the data and leaves no temp files", async () => {
    const dir = await makeFixtureDir()
    const data = createProjectFileData(sampleSource(dir))
    await writeProjectFile(dir, { ...data, sections: { view: { zoom: 2 } } })

    const loaded = await readProjectFile(dir)
    expect(loaded).not.toBeNull()
    expect(loaded?.source).toEqual(data.source)
    expect(loaded?.sections).toEqual({ view: { zoom: 2 } })

    const names = await readdir(dir)
    expect(names.filter((aName) => aName.includes(".tmp-"))).toEqual([])
  })

  test("unknown sections and unknown top-level fields survive a rewrite", async () => {
    const dir = await makeFixtureDir()
    const data = createProjectFileData(sampleSource(dir))
    const foreign = {
      ...data,
      futureTopLevel: { anything: true },
      sections: { fromFutureSubsystem: [1, 2, 3] },
    }
    await writeFile(join(dir, PROJECT_FILE_NAME), JSON.stringify(foreign, null, 2))

    const loaded = await readProjectFile(dir)
    expect(loaded).not.toBeNull()
    await writeProjectFile(dir, {
      ...loaded!,
      sections: { ...loaded!.sections, view: { zoom: 1 } },
    })

    const raw = await readFile(join(dir, PROJECT_FILE_NAME), "utf8")
    const reread = JSON.parse(raw) as Record<string, unknown>
    expect(reread.futureTopLevel).toEqual({ anything: true })
    expect((reread.sections as Record<string, unknown>).fromFutureSubsystem).toEqual([1, 2, 3])
    expect((reread.sections as Record<string, unknown>).view).toEqual({ zoom: 1 })
  })

  test("a missing file reads as null without side effects", async () => {
    const dir = await makeFixtureDir()
    expect(await readProjectFile(dir)).toBeNull()
    expect(await readdir(dir)).toEqual([])
  })

  test("corrupt JSON is moved aside to .broken-<ts>, original bytes preserved", async () => {
    const dir = await makeFixtureDir()
    await writeFile(join(dir, PROJECT_FILE_NAME), "{ not json")

    expect(await readProjectFile(dir)).toBeNull()
    expect(existsSync(join(dir, PROJECT_FILE_NAME))).toBe(false)

    const names = await readdir(dir)
    const broken = names.filter((aName) => aName.startsWith(`${PROJECT_FILE_NAME}.broken-`))
    expect(broken.length).toBe(1)
    expect(await readFile(join(dir, broken[0]!), "utf8")).toBe("{ not json")
  })

  test("a foreign schemaVersion is treated as broken, not silently rewritten", async () => {
    const dir = await makeFixtureDir()
    const data = createProjectFileData(sampleSource(dir))
    await writeFile(join(dir, PROJECT_FILE_NAME), JSON.stringify({ ...data, schemaVersion: 99 }))

    expect(await readProjectFile(dir)).toBeNull()
    const names = await readdir(dir)
    expect(names.some((aName) => aName.startsWith(`${PROJECT_FILE_NAME}.broken-`))).toBe(true)
  })

  test("SerialQueues: same key runs sequentially, different keys interleave, rejection does not poison the queue", async () => {
    const queues = new SerialQueues()
    const order: string[] = []
    let releaseFirst = () => {}
    const firstGate = new Promise<void>((aResolve) => {
      releaseFirst = aResolve
    })

    const first = queues.run("a", async () => {
      await firstGate
      order.push("a1")
    })
    const second = queues.run("a", async () => {
      order.push("a2")
    })
    const other = queues.run("b", async () => {
      order.push("b1")
    })

    await other
    expect(order).toEqual(["b1"])

    releaseFirst()
    await Promise.all([first, second])
    expect(order).toEqual(["b1", "a1", "a2"])

    await expect(queues.run("a", async () => {
      throw new Error("boom")
    })).rejects.toThrow("boom")
    await queues.run("a", async () => {
      order.push("a3")
    })
    expect(order).toEqual(["b1", "a1", "a2", "a3"])
  })
})

describe("ProjectStore core API (PR1.3 / PR-D5, PR-D8)", () => {
  const makeStoreFixture = async (): Promise<{ root: string; sourceDir: string; store: ReturnType<typeof createProjectStore> }> => {
    const root = await makeFixtureDir()
    const sourceDir = await makeFixtureDir()
    const store = createProjectStore({ resolveUserDataRoot: () => root })
    return { root, sourceDir, store }
  }

  const makeSourceFile = async (aDir: string, aName: string, aContent = "<gnaural/>"): Promise<string> => {
    const path = join(aDir, aName)
    await writeFile(path, aContent)
    return path
  }

  test("openProject provisions the folder + scp.json; reopening (any path case) finds the same project", async () => {
    const { root, sourceDir, store } = await makeStoreFixture()
    const source = await makeSourceFile(sourceDir, "Alpha.gnaural")

    const first = await store.openProject(source)
    expect(first.sourceStatus).toBe("ok")
    expect(existsSync(join(root, PROJECTS_DIR_NAME, first.id, PROJECT_FILE_NAME))).toBe(true)

    const second = await store.openProject(foldsCase ? source.toUpperCase() : source)
    expect(second.id).toBe(first.id)
    expect(second.source.path).toBe(first.source.path)

    const dirs = await readdir(join(root, PROJECTS_DIR_NAME))
    expect(dirs).toEqual([first.id])
  })

  test("openProject refreshes the source fingerprint after the file changes", async () => {
    const { sourceDir, store } = await makeStoreFixture()
    const source = await makeSourceFile(sourceDir, "grow.gnaural", "12345")

    const first = await store.openProject(source)
    expect(first.source.sizeBytes).toBe(5)

    await writeFile(source, "1234567890")
    const second = await store.openProject(source)
    expect(second.source.sizeBytes).toBe(10)
  })

  test("openProject on a missing source file fails with 404", async () => {
    const { sourceDir, store } = await makeStoreFixture()
    await expectStoreError(store.openProject(join(sourceDir, "nope.gnaural")), 404)
  })

  test("sections: put/get round-trip, null deletes, unknown project 404, bad name 400", async () => {
    const { sourceDir, store } = await makeStoreFixture()
    const source = await makeSourceFile(sourceDir, "sec.gnaural")
    const info = await store.openProject(source)

    await store.putSection(info.id, "gtrackLanes", { order: [2, 1] })
    expect(await store.getSection(info.id, "gtrackLanes")).toEqual({ order: [2, 1] })
    expect(await store.getSection(info.id, "absent")).toBeNull()

    const afterDelete = await store.putSection(info.id, "gtrackLanes", null)
    expect(afterDelete.sections).toEqual([])

    await expectStoreError(store.putSection("ghost-00000000", "view", {}), 404)
    await expectStoreError(store.getSection(info.id, "bad name!"), 400)
  })

  test("undoJournalBytes counts only the undo-log folder (UR-D3): a stray undo.json is invisible", async () => {
    const { root, sourceDir, store } = await makeStoreFixture()
    const source = await makeSourceFile(sourceDir, "footprint.gnaural")
    const opened = await store.openProject(source)
    expect(opened.undoJournalBytes).toBeNull()

    // A stray legacy undo.json (nothing produces these anymore) is not counted.
    await writeFile(
      join(root, PROJECTS_DIR_NAME, opened.id, UNDO_FILE_NAME),
      `${JSON.stringify({ schemaVersion: 1, updatedAt: "x", journal: { entries: ["legacy"] } })}\n`,
    )
    expect((await store.getProject(opened.id))?.undoJournalBytes).toBeNull()

    const logDir = join(root, PROJECTS_DIR_NAME, opened.id, UNDO_LOG_DIR_NAME)
    const { mkdir } = await import("node:fs/promises")
    await mkdir(logDir, { recursive: true })
    await writeFile(join(logDir, "seg-00000001.jsonl"), "x".repeat(100))
    await writeFile(join(logDir, "refs.json"), "y".repeat(20))
    expect((await store.getProject(opened.id))?.undoJournalBytes).toBe(120)
  })

  test("deleteProject removes only a real project folder; evil ids are rejected", async () => {
    const { root, sourceDir, store } = await makeStoreFixture()
    const source = await makeSourceFile(sourceDir, "del.gnaural")
    const info = await store.openProject(source)

    expect(isSafeProjectId("../escape-00000000")).toBe(false)
    await expectStoreError(store.deleteProject("../escape-00000000"), 400)
    await expectStoreError(store.deleteProject("ghost-00000000"), 404)

    await store.deleteProject(info.id)
    expect(existsSync(join(root, PROJECTS_DIR_NAME, info.id))).toBe(false)
  })

  test("relink keeps the id and folder; reopening by the new path finds the project via the scan fallback", async () => {
    const { sourceDir, store } = await makeStoreFixture()
    const oldSource = await makeSourceFile(sourceDir, "old-name.gnaural")
    const newSource = await makeSourceFile(sourceDir, "new-name.gnaural")

    const info = await store.openProject(oldSource)
    await store.putSection(info.id, "view", { zoom: 3 })

    const relinked = await store.relinkProject(info.id, newSource)
    expect(relinked.id).toBe(info.id)
    expect(relinked.source.path).toBe(normalizeSourcePath(newSource))

    const reopened = await store.openProject(newSource)
    expect(reopened.id).toBe(info.id)
    expect(await store.getSection(reopened.id, "view")).toEqual({ zoom: 3 })
  })

  test("getProject reports a deleted source as missing; listProjects sorts by updatedAt and skips broken dirs without touching them", async () => {
    const { root, sourceDir, store } = await makeStoreFixture()
    const first = await makeSourceFile(sourceDir, "first.gnaural")
    const second = await makeSourceFile(sourceDir, "second.gnaural")

    const firstInfo = await store.openProject(first)
    await new Promise((aResolve) => setTimeout(aResolve, 5))
    const secondInfo = await store.openProject(second)

    const { rm: rmFile } = await import("node:fs/promises")
    await rmFile(first, { force: true })
    const refreshed = await store.getProject(firstInfo.id)
    expect(refreshed?.sourceStatus).toBe("missing")

    const brokenDir = join(root, PROJECTS_DIR_NAME, "broken-deadbeef")
    const { mkdir: mkdirP } = await import("node:fs/promises")
    await mkdirP(brokenDir, { recursive: true })
    await writeFile(join(brokenDir, PROJECT_FILE_NAME), "{ not json")

    const listed = await store.listProjects()
    expect(listed.map((aInfo) => aInfo.id)).toEqual([secondInfo.id, firstInfo.id])
    expect(await readFile(join(brokenDir, PROJECT_FILE_NAME), "utf8")).toBe("{ not json")
  })
})

describe("export/import bundle (PR5.1+PR5.2 / PR-D10)", () => {
  test("export -> import on another root restores sections and the undo LOG byte-for-byte (S15)", async () => {
    const rootA = await makeFixtureDir()
    const rootB = await makeFixtureDir()
    const sourceDir = await makeFixtureDir()
    const source = join(sourceDir, "bundle.gnaural")
    await writeFile(source, "<gnaural/>")

    const versionLogA = createVersionLogStore()
    const storeA = createProjectStore({ resolveUserDataRoot: () => rootA, versionLog: versionLogA })
    const info = await storeA.openProject(source)
    await storeA.putSection(info.id, "view", { zoom: 4 })

    // Seed a log with a graft root, an orphan branch and refs — the shapes GC leaves behind.
    const logDirA = join(rootA, PROJECTS_DIR_NAME, info.id, UNDO_LOG_DIR_NAME)
    await versionLogA.append(
      logDirA,
      [
        { cid: "r", parent: null, type: "snapshot", atMs: 1, payload: { sig: "s" } },
        { cid: "a", parent: "r", type: "delta", atMs: 2, payload: { v: 1 } },
        { cid: "b", parent: "a", type: "delta", atMs: 3, payload: { v: 2 } },
      ],
      { advanceMain: true },
    )
    await versionLogA.append(logDirA, [{ cid: "orphan", parent: "r", type: "delta", atMs: 4, payload: null }], {})
    await versionLogA.putRefs(logDirA, { head: "a", tags: { pin: "b" } })
    const sourceCommits = await versionLogA.listCommits(logDirA)
    const sourceRefs = await versionLogA.getRefs(logDirA)

    const bundle = await storeA.exportProject(info.id)
    expect(bundle.kind).toBe("SoundCoreProjectExport")
    expect(bundle.undoLog?.commits).toEqual(sourceCommits)
    expect(bundle.undoLog?.refs).toEqual(sourceRefs)
    expect(bundle.undo).toBeUndefined()

    const versionLogB = createVersionLogStore()
    const storeB = createProjectStore({ resolveUserDataRoot: () => rootB, versionLog: versionLogB })
    const imported = await storeB.importProject(JSON.parse(JSON.stringify(bundle)), false)
    expect(imported.id).toBe(info.id)
    expect(await storeB.getSection(imported.id, "view")).toEqual({ zoom: 4 })

    const logDirB = join(rootB, PROJECTS_DIR_NAME, imported.id, UNDO_LOG_DIR_NAME)
    expect(await versionLogB.listCommits(logDirB)).toEqual(sourceCommits)
    expect(await versionLogB.getRefs(logDirB)).toEqual(sourceRefs)
  })

  test("a pre-VL bundle's legacy `undo` journal is ignored on import (UR-D2): no undo.json, empty log", async () => {
    const root = await makeFixtureDir()
    const sourceDir = await makeFixtureDir()
    const source = join(sourceDir, "old-bundle.gnaural")
    await writeFile(source, "<gnaural/>")

    const versionLog = createVersionLogStore()
    const store = createProjectStore({ resolveUserDataRoot: () => root, versionLog })
    const info = await store.openProject(source)
    const bundle = await store.exportProject(info.id)
    const legacyBundle = { ...JSON.parse(JSON.stringify(bundle)), undo: { version: 3, steps: [] } }

    // Overwrite-import over a dir still holding a stale undo.json: swept, never read back.
    await writeFile(
      join(root, PROJECTS_DIR_NAME, info.id, UNDO_FILE_NAME),
      `${JSON.stringify({ schemaVersion: 1, updatedAt: "x", journal: { version: 3, steps: [] } })}\n`,
    )
    const imported = await store.importProject(legacyBundle, true)
    expect(existsSync(join(root, PROJECTS_DIR_NAME, imported.id, UNDO_FILE_NAME))).toBe(false)
    expect(await versionLog.listCommits(join(root, PROJECTS_DIR_NAME, imported.id, UNDO_LOG_DIR_NAME))).toEqual([])
  })

  test("import conflicts with 409 unless overwrite; junk bundles are rejected with 400", async () => {
    const root = await makeFixtureDir()
    const sourceDir = await makeFixtureDir()
    const source = join(sourceDir, "clash.gnaural")
    await writeFile(source, "<gnaural/>")

    const store = createProjectStore({ resolveUserDataRoot: () => root })
    const info = await store.openProject(source)
    await store.putSection(info.id, "view", { zoom: 1 })
    const bundle = await store.exportProject(info.id)

    await store.putSection(info.id, "view", { zoom: 9 })
    await expectStoreError(store.importProject(bundle, false), 409)
    expect(await store.getSection(info.id, "view")).toEqual({ zoom: 9 })

    const overwritten = await store.importProject(bundle, true)
    expect(overwritten.id).toBe(info.id)
    expect(await store.getSection(info.id, "view")).toEqual({ zoom: 1 })

    await expectStoreError(store.importProject({ nope: true }, false), 400)
  })
})

describe("copyProjectsTree (PR3.2 / PR-D6)", () => {
  test("copies project folders recursively, skips existing destinations, leaves the source intact", async () => {
    const fromRoot = await makeFixtureDir()
    const toRoot = await makeFixtureDir()
    const sourceDir = await makeFixtureDir()
    const store = createProjectStore({ resolveUserDataRoot: () => fromRoot })

    await writeFile(join(sourceDir, "one.gnaural"), "<gnaural/>")
    await writeFile(join(sourceDir, "two.gnaural"), "<gnaural/>")
    const first = await store.openProject(join(sourceDir, "one.gnaural"))
    await writeFile(
      join(fromRoot, PROJECTS_DIR_NAME, first.id, UNDO_FILE_NAME),
      `${JSON.stringify({ schemaVersion: 1, updatedAt: "x", journal: { entries: [1] } })}\n`,
    )
    const second = await store.openProject(join(sourceDir, "two.gnaural"))

    const summary = await copyProjectsTree(fromRoot, toRoot)
    expect(summary).toEqual({ copied: 2, skipped: 0 })
    expect(existsSync(join(toRoot, PROJECTS_DIR_NAME, first.id, PROJECT_FILE_NAME))).toBe(true)
    expect(existsSync(join(toRoot, PROJECTS_DIR_NAME, first.id, UNDO_FILE_NAME))).toBe(true)
    expect(existsSync(join(fromRoot, PROJECTS_DIR_NAME, second.id, PROJECT_FILE_NAME))).toBe(true)

    const again = await copyProjectsTree(fromRoot, toRoot)
    expect(again).toEqual({ copied: 0, skipped: 2 })
  })

  test("same root or missing source tree is a no-op", async () => {
    const root = await makeFixtureDir()
    expect(await copyProjectsTree(root, root)).toEqual({ copied: 0, skipped: 0 })
    const empty = await makeFixtureDir()
    expect(await copyProjectsTree(empty, root)).toEqual({ copied: 0, skipped: 0 })
  })
})

describe("defaultUserDataRoot (PR1.4 / PR-D6)", () => {
  test("resolves to %LOCALAPPDATA%\\KKSoundCore when LOCALAPPDATA is set", () => {
    const original = process.env.LOCALAPPDATA
    process.env.LOCALAPPDATA = join(tmpdir(), "local-app-data")
    try {
      // GCY3.5 (GCY-D27): the name is the host's parameter — MindWave's `KKSoundCore` lands where the
      // literal did; another host's name lands under its own folder, not under MindWave's.
      expect(defaultUserDataRoot("KKSoundCore")).toBe(join(tmpdir(), "local-app-data", "KKSoundCore"))
      expect(defaultUserDataRoot("Gnauralcity")).toBe(join(tmpdir(), "local-app-data", "Gnauralcity"))
    } finally {
      if (original === undefined) {
        delete process.env.LOCALAPPDATA
      } else {
        process.env.LOCALAPPDATA = original
      }
    }
  })
})

// JF4.2 (JF-D23): the routing used to take a log NAME from the client and answer with a draft log
// under track-drafts/, so these tests pinned the traversal defence as much as the routing. Drafts are
// gone; a project has exactly one log directory and no name to validate.
describe("project log dir routing", () => {
  const dir = join("C:", "data", "projects", "demo-1234abcd")

  test("a project addresses its one undo log", () => {
    expect(resolveProjectLogDir(dir)).toBe(join(dir, UNDO_LOG_DIR_NAME))
  })
})

// F-0011 (2026-08-08, владелец: «Почини F-0011»): конвейер рендера пишет временный вход рядом с
// исходником (`.solo-<pid>-<uuid>.gnaural`, `.sl-…`, `.pm-…` — иначе Gnaural не найдёт preparse-
// генераторы и PCM-файлы), и для этого файла заводился НАСТОЯЩИЙ проект: каталог, журнал и тень на
// 161 КБ. Файл живёт секунду, проект остаётся сиротой. Замечено метрикой корпуса: projects 1 -> 2,
// segBytes и shadowBytes ровно удвоились.
describe("временные входы рендера не становятся проектами (F-0011)", () => {
  const makeFixture = async (): Promise<{ root: string; sourceDir: string; store: ReturnType<typeof createProjectStore> }> => {
    const root = await makeFixtureDir()
    const sourceDir = await makeFixtureDir()
    return { root, sourceDir, store: createProjectStore({ resolveUserDataRoot: () => root }) }
  }
  const write = async (aDir: string, aName: string): Promise<string> => {
    const path = join(aDir, aName)
    await writeFile(path, "<gnaural/>")
    return path
  }

  test("openProject отказывает для файла, имя которого начинается с точки, и НИЧЕГО не создаёт", async () => {
    const { root, sourceDir, store } = await makeFixture()
    for (const name of [
      ".solo-664-f6caf737.gnaural",   // spectrogram-audio-source: withRenderInputFile("solo")
      ".solor-39716-51420fec.gnaural", // он же для ranged-рендера
      ".sl-1192-4b14cde0.gnaural",     // server.ts: однолуповая копия
      ".pm-14880-2906d606.gnaural",    // server.ts: копия с project mute
      ".ForestMeditation.gnaural.tmp-2d4f14d3.gnaural", // атомарная запись редактора
    ]) {
      await expectStoreError(store.openProject(await write(sourceDir, name)), 400)
    }
    // Ни одного каталога проекта: временный файл не оставляет следа в хранилище.
    const projectsRoot = join(root, PROJECTS_DIR_NAME)
    const created = existsSync(projectsRoot) ? await readdir(projectsRoot) : []
    expect(created).toEqual([])
  })

  test("НЕГАТИВНЫЙ: обычный файл открывается как раньше — точка внутри имени не мешает", async () => {
    const { store, sourceDir } = await makeFixture()
    const normal = await store.openProject(await write(sourceDir, "ForestMeditation.gnaural"))
    expect(normal.id.length).toBeGreaterThan(0)
    const dotted = await store.openProject(await write(sourceDir, "v1.2 mix.gnaural"))
    expect(dotted.id.length).toBeGreaterThan(0)
    expect(dotted.id).not.toBe(normal.id)
  })
})

// project-temp-files PTF1.2/PTF2.1 (владелец 2026-08-10: «временные файлы не должны появляться в
// папке рядом с gnaural файлом»). Резолвер — единственное место, которое решает, куда лягут рабочие
// копии, поэтому замок стоит здесь: прогон интерфейса на корпусе до этой ветки рендера не доходит и
// был бы зелёным при любой починке.
describe("resolveTempDir — куда ложатся рабочие копии расписания (PTF1.2)", () => {
  const makeFixture = async (): Promise<{ store: ReturnType<typeof createProjectStore>; sourceDir: string; root: string }> => {
    const root = await mkdtemp(join(tmpdir(), "ptf-root-"))
    const sourceDir = await mkdtemp(join(tmpdir(), "ptf-src-"))
    return { store: createProjectStore({ resolveUserDataRoot: () => root }), sourceDir, root }
  }

  test("у открытого проекта копии идут в его tmp", async () => {
    const { store, sourceDir } = await makeFixture()
    const source = join(sourceDir, "Schedule.gnaural")
    await writeFile(source, "<gnaural/>")
    const info = await store.openProject(source)

    expect(await store.resolveTempDir(source)).toBe(join(info.dir, "tmp"))
  })

  test("вход рендера — уже копия в tmp проекта: возвращается ТА ЖЕ папка, а не null", async () => {
    const { store, sourceDir } = await makeFixture()
    const source = join(sourceDir, "Schedule.gnaural")
    await writeFile(source, "<gnaural/>")
    const info = await store.openProject(source)
    const tempDir = (await store.resolveTempDir(source)) as string
    // Двухступенчатый рендер: соло-копия, а от неё — диапазонная. Именно на втором шаге .slr уезжал
    // обратно к исходнику, потому что имя копии начинается с точки.
    const nested = join(tempDir, ".solor-123-11111111-2222-3333-4444-555555555555.gnaural")
    await writeFile(nested, "<gnaural/>")

    expect(await store.resolveTempDir(nested)).toBe(join(info.dir, "tmp"))
  })

  test("служебный файл рядом с исходником проектом не становится (F-0011) — null", async () => {
    const { store, sourceDir } = await makeFixture()
    const hidden = join(sourceDir, ".solor-123-11111111-2222-3333-4444-555555555555.gnaural")
    await writeFile(hidden, "<gnaural/>")

    expect(await store.resolveTempDir(hidden)).toBeNull()
  })

  test("проекта ещё нет — null, и папка проекта НЕ создаётся", async () => {
    const { store, sourceDir, root } = await makeFixture()
    const source = join(sourceDir, "Untouched.gnaural")
    await writeFile(source, "<gnaural/>")

    expect(await store.resolveTempDir(source)).toBeNull()
    expect(await readdir(join(root, "projects")).catch(() => [])).toEqual([])
  })
})

// --- new-project NP2.1 (NP-D1, NP-D2, NP-D3, NP-D16): проект по умолчанию ----------------------
//
// Ручки create-default/reset-default — единственное место, где сервер САМ пишет документ. Замки
// стоят здесь, а не у маршрута, потому что здесь же живут оба правила, которые легко разъехаться:
// «noname — обычный проект» (папка, журнал и tmp по общему правилу, NP-D1) и «сервер умолчаний не
// знает» (NP-D16 — присланное либо проходит проверку формы, либо это 400, и своего значения
// сервер не подставляет никогда).

const NP_DEFAULTS = {
  durationSec: 60,
  baseFreq: 200,
  beatFreq: 10,
  volL: 0.5,
  volR: 0.4,
  voiceTypeIndex: 0,
} as const

const NP_DEFAULT_FIELDS = ["durationSec", "baseFreq", "beatFreq", "volL", "volR", "voiceTypeIndex"] as const

interface DefaultProjectFixture {
  readonly root: string
  readonly store: ReturnType<typeof createProjectStore>
  readonly versionLog: ReturnType<typeof createVersionLogStore>
  /** Путь, который ручка обязана вернуть: `<root>/documents/noname.gnaural`. */
  readonly path: string
}

const makeDefaultProjectFixture = async (aPrefix?: string): Promise<DefaultProjectFixture> => {
  const root = resolve(await makeFixtureDir(aPrefix))
  const versionLog = createVersionLogStore()
  return {
    root,
    versionLog,
    store: createProjectStore({ resolveUserDataRoot: () => root, versionLog }),
    path: join(root, DOCUMENTS_DIR_NAME, DEFAULT_PROJECT_FILE_NAME),
  }
}

describe("проект по умолчанию noname: create-default (NP2.1 / NP-D1, NP-D2)", () => {
  test("файла нет — создаются и файл в documents/, и папка проекта по общему правилу", async () => {
    const { root, store, path } = await makeDefaultProjectFixture()

    const result = await store.createDefaultProject(NP_DEFAULTS)

    expect(result.created).toBe(true)
    expect(result.path).toBe(path)
    expect(existsSync(path)).toBe(true)
    expect(await readFile(path, "utf8")).toBe(buildNonameTemplateXml(NP_DEFAULTS))

    // NP-D1: никакого спецслучая — папка называется <slug>-<hash8> от пути файла, как у любого
    // другого проекта, и в ней лежит обычный project.scp.json.
    const dir = join(root, PROJECTS_DIR_NAME, projectDirName(path))
    expect(result.project.id).toBe(projectDirName(path))
    expect(result.project.dir).toBe(dir)
    expect(existsSync(join(dir, PROJECT_FILE_NAME))).toBe(true)
    expect(result.project.source.path).toBe(path)
    expect(result.project.sourceStatus).toBe("ok")
    expect(result.project.sections).toEqual([])
    // Журнал и tmp — штатные, то есть появляются от первой правки, а не от создания проекта.
    expect(existsSync(join(dir, UNDO_LOG_DIR_NAME))).toBe(false)
    expect(existsSync(join(dir, TEMP_DIR_NAME))).toBe(false)
  })

  test("повторный вызов возвращает ТОТ ЖЕ путь и проект и не трогает файл", async () => {
    const { store, path } = await makeDefaultProjectFixture()
    const first = await store.createDefaultProject(NP_DEFAULTS)

    // Содержимое, а не mtime: только оно отличает «не переписали» от «переписали тем же самым».
    const edited = "<gnaural><title>уже правленный noname</title></gnaural>\n"
    await writeFile(path, edited)

    const second = await store.createDefaultProject({ ...NP_DEFAULTS, durationSec: 999 })

    expect(second.created).toBe(false)
    expect(second.path).toBe(first.path)
    expect(second.project.id).toBe(first.project.id)
    expect(second.project.dir).toBe(first.project.dir)
    expect(await readFile(path, "utf8")).toBe(edited)
  })

  test("кириллический корень данных (NP-D1): и create, и reset доезжают", async () => {
    const { store, path } = await makeDefaultProjectFixture("проект-хранилище-")

    const created = await store.createDefaultProject(NP_DEFAULTS)
    expect(created.created).toBe(true)
    expect(created.path).toBe(path)
    expect(existsSync(path)).toBe(true)

    const reset = await store.resetDefaultProject(NP_DEFAULTS)
    expect(reset.path).toBe(path)
    expect(reset.project.id).toBe(created.project.id)
    expect(await readFile(path, "utf8")).toBe(buildNonameTemplateXml(NP_DEFAULTS))
  })
})

describe("проект по умолчанию noname: reset-default (NP2.1 / NP-D3)", () => {
  test("«Очистить» сносит папку проекта вместе с журналом и переписывает файл заготовкой", async () => {
    const { store, versionLog, path } = await makeDefaultProjectFixture()
    const created = await store.createDefaultProject(NP_DEFAULTS)
    const logDir = resolveProjectLogDir(created.project.dir)

    await versionLog.append(
      logDir,
      [{ cid: "root", parent: null, type: "snapshot", atMs: 1, payload: { note: "до очистки" } }],
      { advanceMain: true },
    )
    await store.putSection(created.project.id, "lanes", { any: 1 })
    expect((await versionLog.listCommits(logDir)).length).toBe(1)
    expect(existsSync(join(created.project.dir, UNDO_LOG_DIR_NAME))).toBe(true)

    // Документ к этому моменту уже не заготовка — иначе «переписан» не отличить от «не тронут».
    await writeFile(path, "<gnaural><title>наработки владельца</title></gnaural>\n")

    const reset = await store.resetDefaultProject({ ...NP_DEFAULTS, durationSec: 30 })

    expect(reset.path).toBe(path)
    expect(reset.project.id).toBe(created.project.id)
    expect(reset.project.dir).toBe(created.project.dir)
    expect(reset.project.sections).toEqual([])
    expect(await readFile(path, "utf8")).toBe(buildNonameTemplateXml({ ...NP_DEFAULTS, durationSec: 30 }))
    expect(existsSync(join(reset.project.dir, UNDO_LOG_DIR_NAME))).toBe(false)
    expect(existsSync(join(reset.project.dir, TEMP_DIR_NAME))).toBe(false)
    // Главное здесь: журнал не читается через ТОТ ЖЕ живой стор. Его состояния лежат в памяти
    // по каталогу и спокойно переживают rm — если их не забыть, listCommits вернёт мёртвый коммит,
    // а следующий append примет наследника несуществующего родителя (F-0013).
    expect(await versionLog.listCommits(logDir)).toEqual([])
    expect(await versionLog.getRefs(logDir)).toEqual({ main: null, head: null, tags: {} })
  })

  test("reset на пустом месте (ни файла, ни папки проекта) просто создаёт их", async () => {
    const { root, store, path } = await makeDefaultProjectFixture()

    const reset = await store.resetDefaultProject(NP_DEFAULTS)

    expect(reset.path).toBe(path)
    expect(await readFile(path, "utf8")).toBe(buildNonameTemplateXml(NP_DEFAULTS))
    expect(existsSync(join(root, PROJECTS_DIR_NAME, projectDirName(path), PROJECT_FILE_NAME))).toBe(true)
  })

  test("негодные умолчания не стоят журнала: отказ ДО удаления (порядок шагов reset)", async () => {
    const { store, versionLog, path } = await makeDefaultProjectFixture()
    const created = await store.createDefaultProject(NP_DEFAULTS)
    const logDir = resolveProjectLogDir(created.project.dir)
    await versionLog.append(
      logDir,
      [{ cid: "root", parent: null, type: "snapshot", atMs: 1, payload: null }],
      { advanceMain: true },
    )

    await expectStoreError(store.resetDefaultProject({ ...NP_DEFAULTS, durationSec: 0 }), 400)

    expect((await versionLog.listCommits(logDir)).length).toBe(1)
    expect(existsSync(join(created.project.dir, UNDO_LOG_DIR_NAME))).toBe(true)
    expect(await readFile(path, "utf8")).toBe(buildNonameTemplateXml(NP_DEFAULTS))
  })
})

// --- new-project NP7.5 (NP-D28): «Очистить» — всё или ничего -------------------------------------
//
// Решение владельца: «при неудаче не меняется ничего». Находка NP6.4 — прежний порядок (папка
// проекта сносится первой) при занятом документе отвечал отказом, а журнал к тому моменту уже был
// удалён. Теперь папка отодвигается в `projects/.reset-trash/<id>.<uuid>/`, документ переписывается,
// и только после его удачи отодвинутое удаляется. Три замка: отказ ничего не меняет (а), удача не
// оставляет следа (б), сорванное удаление отодвинутого не становится журналом проекта ни у кого (в).

/** Имя каталога отложенных папок НА ДИСКЕ. Литерал, а не импорт: это формат диска, от которого
 *  зависят одноуровневые читатели `projects/` вне стора (пробы uitest), — и замок (в) сверяет его
 *  с тем, что оставляет настоящий сброс, так что разъехаться молча они не могут. */
const RESET_TRASH_ON_DISK = ".reset-trash"

const NONAME_OWNER_XML = "<gnaural><title>наработки владельца</title></gnaural>\n"
const RESET_DEFAULTS = { ...NP_DEFAULTS, durationSec: 30 } as const

interface SeededNoname {
  readonly project: ProjectInfo
  readonly logDir: string
  readonly projectsRoot: string
}

/** noname «в работе»: журнал из двух коммитов, секция, рабочая копия в tmp/ и правленый документ —
 *  иначе «переписан» не отличить от «не тронут», а «вернулась» — от «пустая папка на месте». */
const seedNonameInWork = async (aFixture: DefaultProjectFixture): Promise<SeededNoname> => {
  const created = await aFixture.store.createDefaultProject(NP_DEFAULTS)
  const logDir = resolveProjectLogDir(created.project.dir)
  await aFixture.versionLog.append(
    logDir,
    [
      { cid: "c1", parent: null, type: "snapshot", atMs: 10, payload: { note: "снимок" } },
      { cid: "c2", parent: "c1", type: "delta", atMs: 20, payload: { note: "шаг" } },
    ],
    { advanceMain: true },
  )
  await aFixture.store.putSection(created.project.id, "gtrackLanes", { order: [2, 1] })
  await mkdir(join(created.project.dir, TEMP_DIR_NAME), { recursive: true })
  await writeFile(join(created.project.dir, TEMP_DIR_NAME, "render.gnaural"), "рабочая копия", "utf8")
  await writeFile(aFixture.path, NONAME_OWNER_XML, "utf8")

  return { project: created.project, logDir, projectsRoot: join(aFixture.root, PROJECTS_DIR_NAME) }
}

/** Каталоги `projects/`, которые прочтутся проектом у читателя ОДНОГО уровня — так смотрят и стор
 *  (listProjects, обход locateProject), и пробы uitest (`project-dir.ts`, np33): есть
 *  `projects/<имя>/project.scp.json`. */
const projectDirsOnDisk = async (aProjectsRoot: string): Promise<string[]> => {
  const out: string[] = []
  for (const name of await readdir(aProjectsRoot).catch(() => [] as string[])) {
    if (existsSync(join(aProjectsRoot, name, PROJECT_FILE_NAME))) {
      out.push(name)
    }
  }
  return out.sort()
}

describe("«Очистить» — всё или ничего (NP7.5 / NP-D28)", () => {
  test.if(onWindows)("ЗАМОК (а): документ занят — 409 «stop playback and retry», и НИ журнал, НИ файл не изменились", async () => {
    const fixture = await makeDefaultProjectFixture()
    const seeded = await seedNonameInWork(fixture)
    const documentsDir = join(fixture.root, DOCUMENTS_DIR_NAME)
    const projectsBefore = await snapshotTree(seeded.projectsRoot)
    const projectNamesBefore = (await readdir(seeded.projectsRoot)).sort()
    const documentsBefore = await snapshotTree(documentsDir)

    // Держатель из замера NP6.4: документ открыт на чтение. `rename` ПОВЕРХ открытого файла на
    // Windows — EPERM (замерено: Bun, openSync "r"), а заготовку writeTextFileAtomic кладёт именно
    // так. Папку проекта этот держатель не держит — значит отказ случается на ВТОРОМ шаге, и
    // проверяется именно возврат отодвинутой папки.
    const handle = openSync(fixture.path, "r")
    try {
      let caught: unknown = null
      try {
        await fixture.store.resetDefaultProject(RESET_DEFAULTS)
      } catch (error) {
        caught = error
      }

      expect(isProjectStoreError(caught)).toBe(true)
      expect(isProjectStoreError(caught) ? caught.status : 0).toBe(409)
      const message = isProjectStoreError(caught) ? caught.message : ""
      expect(message).toMatch(/noname\.gnaural is held by another process \((EPERM|EBUSY|EACCES)\)/)
      expect(message).toContain("stop playback and retry")

      // Файл прежний, и рядом с ним ничего не легло.
      expect(await readFile(fixture.path, "utf8")).toBe(NONAME_OWNER_XML)
      expect(await snapshotTree(documentsDir)).toEqual(documentsBefore)
      // Папка проекта вернулась побайтно — журнал, секции, tmp/, — и в `projects/` нет ни лишнего
      // каталога, ни отложенной папки.
      expect(await snapshotTree(seeded.projectsRoot)).toEqual(projectsBefore)
      expect((await readdir(seeded.projectsRoot)).sort()).toEqual(projectNamesBefore)
      // Журнал читается ТЕМ ЖЕ живым стором и продолжается: отказ не стоил владельцу истории.
      expect((await fixture.versionLog.listCommits(seeded.logDir)).map((aCommit) => aCommit.cid)).toEqual(["c1", "c2"])
      const continued = await fixture.versionLog.append(
        seeded.logDir,
        [{ cid: "c3", parent: "c2", type: "delta", atMs: 30, payload: { note: "после отказа" } }],
        { advanceMain: true },
      )
      expect(continued.rejectedFrom).toBeNull()
    } finally {
      closeSync(handle)
    }

    // Держателя не стало — та же ручка проходит. (НЕГАТИВНАЯ половина: красный выше обязан
    // объясняться ТОЛЬКО открытым документом.)
    const reset = await fixture.store.resetDefaultProject(RESET_DEFAULTS)
    expect(await readFile(fixture.path, "utf8")).toBe(buildNonameTemplateXml(RESET_DEFAULTS))
    expect(reset.project.sections).toEqual([])
    expect(await fixture.versionLog.listCommits(seeded.logDir)).toEqual([])
  })

  test("ЗАМОК (б): штатный сброс — файл равен заготовке, журнала нет, отложенной папки не осталось", async () => {
    const fixture = await makeDefaultProjectFixture()
    const seeded = await seedNonameInWork(fixture)

    const reset = await fixture.store.resetDefaultProject(RESET_DEFAULTS)

    expect(reset.path).toBe(fixture.path)
    expect(await readFile(fixture.path, "utf8")).toBe(buildNonameTemplateXml(RESET_DEFAULTS))
    // Тот же проект (путь не менялся) — заведённый заново: ни секций, ни журнала, ни tmp/.
    expect(reset.project.id).toBe(seeded.project.id)
    expect(reset.project.dir).toBe(seeded.project.dir)
    expect(reset.project.sections).toEqual([])
    expect(reset.project.undoJournalBytes).toBeNull()
    expect(await readdir(reset.project.dir)).toEqual([PROJECT_FILE_NAME])
    // Отложенная папка удалена, а с ней и пустой `.reset-trash`: в `projects/` ровно проект.
    expect(await readdir(seeded.projectsRoot)).toEqual([seeded.project.id])
    // F-0013: журнал забыт и живым стором — продолжение по памяти отвергается.
    expect(await fixture.versionLog.listCommits(seeded.logDir)).toEqual([])
    const orphan = await fixture.versionLog.append(
      seeded.logDir,
      [{ cid: "c3", parent: "c2", type: "delta", atMs: 30, payload: { note: "по забытому журналу" } }],
      { advanceMain: true },
    )
    expect(orphan.rejectedFrom).toBe("c3")
  })

  // Путь «Сохранить как» из noname (NP-D4): копия читает журнал noname ТЕМ ЖЕ стором, клиент тут же
  // уходит в копию и шлёт reset-default, а последний шаг правки ещё может стоять в очереди стора.
  // Отодвинуть папку по rename нельзя, пока внутри открыт хоть один файл (EPERM, замерено), — поэтому
  // замок держит журнал «живым» ровно так, как это бывает в жизни: состояние поднято в память, копия
  // только что его прочла, дописка в полёте. Своих ДОЛГИХ хэндлов у журнала нет (appendFile
  // открывает и закрывает сегмент на каждую запись), а дописку в полёте дренирует quiesce, — сброс
  // обязан пройти, а не отказать собственному журналу проекта.
  test("живой журнал самого проекта сброс не держит: копия, дописка в полёте, сброс проходит", async () => {
    const fixture = await makeDefaultProjectFixture()
    const seeded = await seedNonameInWork(fixture)
    const copyPath = join(fixture.root, DOCUMENTS_DIR_NAME, "Копия noname.gnaural")
    const copy = await fixture.store.copyProject(seeded.project.id, copyPath)

    // Не ждём: дописка встаёт в очередь стора журналов раньше, чем сброс до неё дойдёт.
    const inFlight = fixture.versionLog.append(
      seeded.logDir,
      [{ cid: "c3", parent: "c2", type: "delta", atMs: 30, payload: { note: "последний шаг перед копией" } }],
      { advanceMain: true },
    )
    const reset = await fixture.store.resetDefaultProject(RESET_DEFAULTS)

    // Дописка доехала ДО отодвигания (quiesce), а не воссоздала журнал после него.
    expect((await inFlight).rejectedFrom).toBeNull()
    expect(await readFile(fixture.path, "utf8")).toBe(buildNonameTemplateXml(RESET_DEFAULTS))
    expect(reset.project.undoJournalBytes).toBeNull()
    expect(existsSync(join(reset.project.dir, UNDO_LOG_DIR_NAME))).toBe(false)
    expect(await fixture.versionLog.listCommits(seeded.logDir)).toEqual([])
    expect((await readdir(seeded.projectsRoot)).sort()).toEqual([copy.project.id, seeded.project.id].sort())
    // Копия живёт своей историей — сброс noname её не тронул.
    expect((await fixture.versionLog.listCommits(resolveProjectLogDir(copy.project.dir))).map((aCommit) => aCommit.cid))
      .toEqual(["c1", "c2"])
  })

  // Сорвать удаление по-настоящему. Открытый хэндл Bun этого не умеет: его rm удаляет и открытые
  // файлы (замерено), а открытый файл внутри папки сорвал бы уже её rename (шаг 1). Запрет удаления
  // в ACL даёт ровно нужное (замерено): rename папки проходит, rm отодвинутой — EACCES, и на диске
  // остаётся её часть. Запрещено и само удаление файла (DE), и удаление детей у его каталога (DC):
  // любого одного права NTFS хватает, чтобы удалить. Простое право `D` не годится — оно запрещает
  // и ЧТЕНИЕ (замерено: EPERM), и остаток был бы безопасен сам по себе. Запрет стоит на
  // project.scp.json и сегменте журнала — остаток обязан быть тем, что опасно: ЧИТАЕМЫМ файлом
  // проекта с `source.path` на noname и журналом старого документа.
  describe.if(process.platform === "win32")("отложенную папку не удалось удалить (ACL: запрет удаления)", () => {
    const EVERYONE = "*S-1-1-0"

    const deny = (aPath: string, aRight: "DE" | "DC"): void => {
      const proc = Bun.spawnSync(["icacls", aPath, "/deny", `${EVERYONE}:(${aRight})`])
      if (proc.exitCode !== 0) {
        throw new Error(`icacls /deny failed for ${aPath}: ${proc.stdout.toString()}${proc.stderr.toString()}`)
      }
    }

    const denyDelete = (aFilePath: string): void => {
      deny(dirname(aFilePath), "DC")
      deny(aFilePath, "DE")
    }

    const liftDenies = (aRoot: string): void => {
      Bun.spawnSync(["icacls", aRoot, "/remove:d", EVERYONE, "/T", "/C", "/Q"])
    }

    test("ЗАМОК (в): документ новый, журнала проекта нет, остаток проектом не считается; старт его подбирает", async () => {
      const fixture = await makeDefaultProjectFixture()
      const seeded = await seedNonameInWork(fixture)
      const segment = (await readdir(seeded.logDir)).find((aName) => aName.startsWith("seg-"))
      expect(segment).toBeDefined()
      const segmentName = segment as string

      try {
        denyDelete(join(seeded.project.dir, PROJECT_FILE_NAME))
        denyDelete(join(seeded.logDir, segmentName))

        // Уборка после удачной записи не имеет права стать отказом — документ уже новый.
        const reset = await fixture.store.resetDefaultProject(RESET_DEFAULTS)

        // Предпосылка замка: остаток ДЕЙСТВИТЕЛЬНО пережил сброс и он опасен — без этого проверки
        // ниже были бы зелёными сами по себе.
        const others = (await readdir(seeded.projectsRoot)).filter((aName) => aName !== seeded.project.id)
        expect(others).toEqual([RESET_TRASH_ON_DISK])
        const trashDir = join(seeded.projectsRoot, RESET_TRASH_ON_DISK)
        const leftovers = await readdir(trashDir)
        expect(leftovers.length).toBe(1)
        expect(leftovers[0]!.startsWith(`${seeded.project.id}.`)).toBe(true)
        const leftover = join(trashDir, leftovers[0]!)
        expect((await readProjectFile(leftover, false))?.source.path).toBe(fixture.path)
        expect(existsSync(join(leftover, UNDO_LOG_DIR_NAME, segmentName))).toBe(true)

        // Документ новый, проект заведён заново, журнала у него нет — ни на диске, ни в памяти.
        expect(await readFile(fixture.path, "utf8")).toBe(buildNonameTemplateXml(RESET_DEFAULTS))
        expect(reset.project.id).toBe(seeded.project.id)
        expect(reset.project.dir).toBe(seeded.project.dir)
        expect(reset.project.sections).toEqual([])
        expect(reset.project.undoJournalBytes).toBeNull()
        expect(existsSync(join(reset.project.dir, UNDO_LOG_DIR_NAME))).toBe(false)
        expect(await fixture.versionLog.listCommits(seeded.logDir)).toEqual([])

        // Остаток не проект ни для кого: ни для списка, ни для одноуровневого читателя проб.
        expect((await fixture.store.listProjects()).map((aInfo) => aInfo.id)).toEqual([seeded.project.id])
        expect(await projectDirsOnDisk(seeded.projectsRoot)).toEqual([seeded.project.id])

        // И не журнал noname: даже когда папки проекта нет и открытие идёт запасным обходом по
        // source.path (тот самый, что находит перелинкованные проекты), проект заводится заново по
        // своему id, а не усыновляет отложенную папку.
        await rm(reset.project.dir, { recursive: true, force: true })
        const reopened = await fixture.store.openProject(fixture.path)
        expect(reopened.id).toBe(seeded.project.id)
        expect(reopened.dir).toBe(seeded.project.dir)
        expect(reopened.sections).toEqual([])
        expect(reopened.undoJournalBytes).toBeNull()

        // Старт программы при живом держателе: подобрать не вышло — не беда, отказа нет, документ
        // не тронут, остаток лежит где лежал.
        const restarted = await fixture.store.createDefaultProject(NP_DEFAULTS)
        expect(restarted.created).toBe(false)
        expect(restarted.project.dir).toBe(seeded.project.dir)
        expect(restarted.project.undoJournalBytes).toBeNull()
        expect(await readFile(fixture.path, "utf8")).toBe(buildNonameTemplateXml(RESET_DEFAULTS))
        expect(existsSync(leftover)).toBe(true)
      } finally {
        liftDenies(fixture.root)
      }

      // Держателя не стало — следующий старт подбирает остаток, и `.reset-trash` уходит с ним.
      const started = await fixture.store.createDefaultProject(NP_DEFAULTS)
      expect(started.created).toBe(false)
      expect(await readdir(seeded.projectsRoot)).toEqual([seeded.project.id])
    })
  })

  test("следующий сброс подбирает остатки СВОЕГО проекта и не трогает чужие", async () => {
    const fixture = await makeDefaultProjectFixture()
    const seeded = await seedNonameInWork(fixture)
    const trashDir = join(seeded.projectsRoot, RESET_TRASH_ON_DISK)

    // Остаток прошлого сброса — в той опасной форме, в какой его оставляет сорванное удаление.
    const own = join(trashDir, `${seeded.project.id}.${randomUUID()}`)
    await mkdir(join(own, UNDO_LOG_DIR_NAME), { recursive: true })
    await writeFile(join(own, PROJECT_FILE_NAME), await readFile(join(seeded.project.dir, PROJECT_FILE_NAME)))
    // Чужой: id, который НАЧИНАЕТСЯ с нашего id и точки (слаг с точкой законен), — префиксом его не взять.
    const foreign = join(trashDir, `${seeded.project.id}.b-87654321.${randomUUID()}`)
    await mkdir(foreign, { recursive: true })

    await fixture.store.resetDefaultProject(RESET_DEFAULTS)

    expect(existsSync(own)).toBe(false)
    expect(existsSync(foreign)).toBe(true)
    expect(await readdir(trashDir)).toEqual([basename(foreign)])
    expect(await projectDirsOnDisk(seeded.projectsRoot)).toEqual([seeded.project.id])
  })

  test("перенос корня данных не тащит `.reset-trash` (copyProjectsTree)", async () => {
    const fromRoot = await makeFixtureDir()
    const toRoot = await makeFixtureDir()
    const store = createProjectStore({ resolveUserDataRoot: () => fromRoot })
    const source = join(fromRoot, "Мигрант.gnaural")
    await writeFile(source, "<gnaural/>")
    const opened = await store.openProject(source)
    const leftover = join(fromRoot, PROJECTS_DIR_NAME, RESET_TRASH_ON_DISK, `${opened.id}.${randomUUID()}`)
    await mkdir(leftover, { recursive: true })
    await writeFile(join(leftover, PROJECT_FILE_NAME), await readFile(join(opened.dir, PROJECT_FILE_NAME)))

    expect(await copyProjectsTree(fromRoot, toRoot)).toEqual({ copied: 1, skipped: 0 })
    expect(await readdir(join(toRoot, PROJECTS_DIR_NAME))).toEqual([opened.id])
  })
})

describe("умолчания нового проекта приходят от клиента (NP2.1 / NP-D16)", () => {
  test("тела нет или это не объект — 400, и на диске ничего не заведено", async () => {
    const { root, store } = await makeDefaultProjectFixture()

    await expectStoreError(store.createDefaultProject(undefined), 400)
    await expectStoreError(store.createDefaultProject(null), 400)
    await expectStoreError(store.createDefaultProject([NP_DEFAULTS]), 400)
    await expectStoreError(store.resetDefaultProject(undefined), 400)

    expect(existsSync(join(root, DOCUMENTS_DIR_NAME))).toBe(false)
    expect(existsSync(join(root, PROJECTS_DIR_NAME))).toBe(false)
  })

  test("отсутствие ЛЮБОГО поля — 400 у обеих ручек (сервер своего значения не подставляет)", async () => {
    const { root, store } = await makeDefaultProjectFixture()

    for (const field of NP_DEFAULT_FIELDS) {
      const partial: Record<string, unknown> = { ...NP_DEFAULTS }
      delete partial[field]
      await expectStoreError(store.createDefaultProject(partial), 400)
      await expectStoreError(store.resetDefaultProject(partial), 400)
    }

    expect(existsSync(join(root, DOCUMENTS_DIR_NAME))).toBe(false)
  })

  test("негодные значения — 400 (границы формата, а не выдуманные пределы)", async () => {
    const { store } = await makeDefaultProjectFixture()
    const bad: readonly Record<string, unknown>[] = [
      { durationSec: 0 }, // вторая точка совпала бы с первой — это уже одноточечный голос (NP-D21)
      { durationSec: -1 },
      { durationSec: Number.NaN },
      { durationSec: Number.POSITIVE_INFINITY },
      { durationSec: "60" },
      { baseFreq: -1 },
      { beatFreq: -0.5 },
      { volL: -0.1 },
      { volL: 1.1 },
      { volR: 2 },
      { voiceTypeIndex: 9 }, // типов девять: 0..8 (NP-D8, sam-voice SAM-D1, noise-voice NV-D1)
      { voiceTypeIndex: -1 },
      { voiceTypeIndex: 0.5 },
    ]

    for (const patch of bad) {
      await expectStoreError(store.createDefaultProject({ ...NP_DEFAULTS, ...patch }), 400)
    }
  })

  test("ноль у частот законен: розовый шум пишет basefreq=0 beatfreq=0", async () => {
    const { store, path } = await makeDefaultProjectFixture()

    const result = await store.createDefaultProject({ ...NP_DEFAULTS, baseFreq: 0, beatFreq: 0, voiceTypeIndex: 1 })

    expect(result.created).toBe(true)
    const xml = await readFile(path, "utf8")
    expect(xml).toContain("<type>1</type>")
    expect(xml).toContain('basefreq="0" beatfreq="0"')
  })
})

describe("заготовка noname — документ (NP2.1 / NP-D2)", () => {
  test("блок <voice> собран тем же serializeVoiceBlock, что пишет голос редактор (NP1.3)", () => {
    const xml = buildNonameTemplateXml(NP_DEFAULTS)
    // Если бы заготовка писала теги голоса своей рукой, этот замок ловил бы расхождение в тот же
    // день, когда порядок тегов поменяют в GnauralCore. Заодно он проверяет отступ: блок ставится
    // в документ с приписанным одним шагом, и съехать он может только здесь.
    const expected = serializeVoiceBlock(
      {
        id: 0,
        type: "binaural",
        typeIndex: 0,
        description: "",
        mono: false,
        color: null,
        audioFilePath: "",
        preparse: false,
        points: [
          { id: "", timeSec: 0, baseFreq: 200, beatFreqHalf: 5, volL: 0.5, volR: 0.4 },
          { id: "", timeSec: 60, baseFreq: 200, beatFreqHalf: 5, volL: 0.5, volR: 0.4 },
        ],
      },
      false,
      "  ",
    )

    expect(extractVoiceBlock(xml, 0)).toBe(expected)
    expect(xml).toContain("\n  <voice>\n")
    expect(xml).toContain("\n    <id>0</id>\n")
  })

  test("документные теги: noname, не циклический, теги автора и описания ЕСТЬ (их патчер не создаёт)", () => {
    const xml = buildNonameTemplateXml(NP_DEFAULTS)

    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<gnaural>\n')).toBe(true)
    expect(xml).toContain(`\n  <title>${NONAME_TITLE}</title>\n`)
    // applyScheduleMeta правит только уже существующие теги — без этих двух владелец никогда не
    // смог бы вписать автора и описание из редактора.
    expect(xml).toContain("\n  <author></author>\n")
    expect(xml).toContain("\n  <schedule_description></schedule_description>\n")
    expect(xml).toContain("\n  <loops>1</loops>\n")
    expect(xml).toContain("\n  <overallvolume_left>1</overallvolume_left>\n")
    expect(xml).toContain("\n  <overallvolume_right>1</overallvolume_right>\n")
    expect(xml).toContain("\n  <stereoswap>0</stereoswap>\n")
    // NP-D2 «не циклический» — в файле это вот этот тег (JF-D16), и он обязан стоять над голосом.
    expect(xml).toContain("\n  <mindwave_cyclic>0</mindwave_cyclic>\n")
    expect(xml.indexOf("<mindwave_cyclic>")).toBeLessThan(xml.indexOf("<voice>"))
    expect(xml.endsWith("\n</gnaural>\n")).toBe(true)
    expect(xml.includes("\r")).toBe(false)
  })

  test("умолчания доезжают до entries: одна длительная entry и терминальная нулевая (JF-D16)", () => {
    const xml = buildNonameTemplateXml({ ...NP_DEFAULTS, durationSec: 12.5, beatFreq: 7 })

    expect(xml).toContain('<entry duration="12.5" basefreq="200" beatfreq="7" volume_left="0.5" volume_right="0.4"/>')
    expect(xml).toContain('<entry duration="0" basefreq="200" beatfreq="7" volume_left="0.5" volume_right="0.4"/>')
  })
})

// Заготовку принимает не наш парсер, а движок: правила про `<mindwave_cyclic>` и терминальную
// entry живут в Pascal, и проверять их копией на TypeScript значит проверять копию (замок в той же
// форме, что gtrack-xml.test.ts — через живой exe).
// GCY3.3 (GCY-D34): путь — тем же резолвером, что у сервера (самодельный `..\..\GnauralCore\…` после
// переезда файла в GnauralCore/server указал бы в пустоту, и три блока ниже молча пропускались бы).
// Нет exe — файл красный (один падающий тест); громкий пропуск — только по GNAURAL_EXE_LOCKS=skip
// (gnaural-exe-locks.ts, решение владельца 2026-10-13).
const NONAME_EXE = resolveGnauralExecutablePath().gnauralExePath
const HAS_NONAME_EXE = gnauralExeLocksEnabled("project-store.test.ts")

const runGnaural = (aArgs: readonly string[]): { exitCode: number; stdout: string; stderr: string } => {
  const proc = Bun.spawnSync([NONAME_EXE, ...aArgs], { cwd: dirname(NONAME_EXE) })
  return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() }
}

describe.if(HAS_NONAME_EXE)("заготовка noname глазами движка (NP2.1, живой Gnaural.exe)", () => {
  test("--validate-strict: ok без замечаний; --dump-schedule: не циклическое, один binaural, две entry", async () => {
    const { store, path } = await makeDefaultProjectFixture()
    await store.createDefaultProject(NP_DEFAULTS)

    const validated = runGnaural(["--validate-strict", path])
    expect(validated.exitCode).toBe(0)
    expect(JSON.parse(validated.stdout) as unknown).toEqual({ ok: true, issues: [] })

    const dumped = runGnaural(["--dump-schedule", path])
    expect(dumped.exitCode).toBe(0)
    const dump = JSON.parse(dumped.stdout) as GnauralScheduleData

    expect(dump.title).toBe(NONAME_TITLE)
    expect(dump.loopCount).toBe(1)
    // Дамп пишет `cyclic` ТОЛЬКО когда обёртка выключена — NP-D2 требует именно этого.
    expect(dump.cyclic).toBe(false)
    expect(dump.totalTimeSec).toBe(NP_DEFAULTS.durationSec)
    expect(dump.voiceCount).toBe(1)

    const voice = dump.voices[0]!
    expect(voice.type).toBe("binaural")
    expect(voice.typeIndex).toBe(NP_DEFAULTS.voiceTypeIndex)
    expect(voice.entryCount).toBe(2)
    expect(voice.totalDurationSec).toBe(NP_DEFAULTS.durationSec)

    const first = voice.entries[0]!
    expect(first.durationSec).toBe(NP_DEFAULTS.durationSec)
    expect(first.baseFreqStart).toBe(NP_DEFAULTS.baseFreq)
    expect(first.baseFreqEnd).toBe(NP_DEFAULTS.baseFreq)
    // NP-D16 присылает ПОЛНУЮ частоту биений (атрибут `beatfreq`), движок отдаёт половину.
    expect(first.beatFreqHalfStart).toBe(NP_DEFAULTS.beatFreq / 2)
    expect(first.volLStart).toBe(NP_DEFAULTS.volL)
    expect(first.volRStart).toBe(NP_DEFAULTS.volR)
    // JF-D16: последняя точка при выключенной обёртке — своя терминальная entry нулевой длины.
    expect(voice.entries[1]!.durationSec).toBe(0)
  })

  test("после «Очистить» на диске снова законная заготовка с новой длительностью", async () => {
    const { store, path } = await makeDefaultProjectFixture()
    await store.createDefaultProject(NP_DEFAULTS)
    await writeFile(path, "<gnaural><title>наработки</title></gnaural>\n")

    await store.resetDefaultProject({ ...NP_DEFAULTS, durationSec: 30 })

    expect(JSON.parse(runGnaural(["--validate-strict", path]).stdout) as unknown).toEqual({ ok: true, issues: [] })
    const dump = JSON.parse(runGnaural(["--dump-schedule", path]).stdout) as GnauralScheduleData
    expect(dump.totalTimeSec).toBe(30)
    expect(dump.cyclic).toBe(false)
  })
})

// --- new-project NP2.2 (NP-D4): «Сохранить как» = копия -----------------------------------------
//
// Ручка раздваивает проект: новый документ + новая папка `<slug'>-<hash8'>` со своим журналом,
// секциями и тенью. Два обещания, которые легко разъехаться и потому заперты здесь: копия
// ПОЛНОЦЕННА (её журнал читается, её тень сходится с её же документом), а исходник не меняется НИ
// БАЙТОМ — ни при удачной копии, ни при отказе по коллизии.

const COPY_SOURCE_XML = "<gnaural><title>исходник владельца</title></gnaural>\n"

interface CopyFixture {
  readonly root: string
  /** Каталог «где лежат документы владельца» — отдельный от корня данных, как в жизни. */
  readonly filesDir: string
  readonly store: ReturnType<typeof createProjectStore>
  readonly versionLog: ReturnType<typeof createVersionLogStore>
}

const makeCopyFixture = async (aPrefix?: string): Promise<CopyFixture> => {
  const root = resolve(await makeFixtureDir(aPrefix))
  const filesDir = resolve(await makeFixtureDir(aPrefix))
  const versionLog = createVersionLogStore()
  return { root, filesDir, versionLog, store: createProjectStore({ resolveUserDataRoot: () => root, versionLog }) }
}

interface SeededProject {
  readonly path: string
  readonly info: ProjectInfo
  readonly logDir: string
}

/** Проект «как у владельца в работе»: документ, журнал из двух коммитов, секция, тень и tmp/. */
const seedSourceProject = async (aFixture: CopyFixture, aFileName: string): Promise<SeededProject> => {
  const path = join(aFixture.filesDir, aFileName)
  await writeFile(path, COPY_SOURCE_XML, "utf8")
  const opened = await aFixture.store.openProject(path)
  const logDir = resolveProjectLogDir(opened.dir)

  await aFixture.versionLog.append(
    logDir,
    [
      { cid: "c1", parent: null, type: "snapshot", atMs: 10, payload: { note: "снимок" } },
      { cid: "c2", parent: "c1", type: "delta", atMs: 20, payload: { note: "шаг" } },
    ],
    { advanceMain: true },
  )
  await aFixture.store.putSection(opened.id, "gtrackLanes", { order: [2, 1] })
  // Тень (SM-D6) лежит ФАЙЛОМ в папке проекта и держит идентификаторы точек — ради неё копия и
  // забирает «прочее содержимое» папки, иначе перенесённый журнал ссылался бы в пустоту (F-0003).
  await writeScheduleShadow(opened.dir, path, { points: ["p1", "p2"] })
  // tmp/ — рабочие копии ОДНОГО рендера (PTF-D1): они не должны доехать.
  await mkdir(join(opened.dir, TEMP_DIR_NAME), { recursive: true })
  await writeFile(join(opened.dir, TEMP_DIR_NAME, "ignored.txt"), "не копировать", "utf8")

  const info = await aFixture.store.getProject(opened.id)
  expect(info).not.toBeNull()
  return { path, info: info as ProjectInfo, logDir }
}

/** Содержимое дерева относительными путями — «не изменилось» проверяется по байтам, а не по счёту. */
const snapshotTree = async (aDir: string): Promise<Record<string, string>> => {
  const out: Record<string, string> = {}
  const walk = async (aCurrent: string, aPrefix: string): Promise<void> => {
    for (const entry of await readdir(aCurrent, { withFileTypes: true })) {
      const full = join(aCurrent, entry.name)
      const rel = aPrefix === "" ? entry.name : `${aPrefix}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(full, rel)
      } else {
        out[rel] = await readFile(full, "utf8")
      }
    }
  }
  await walk(aDir, "").catch(() => undefined)
  return out
}

/** Отказ вместе с ТЕКСТОМ: verify шага требует «коллизия имени → 409 с сообщением», а сообщение —
 *  единственное, чем клиент объяснит владельцу, что именно занято (файл или папка проекта). */
const expectStoreErrorMessage = async (aPromise: Promise<unknown>, aStatus: number, aFragment: string): Promise<void> => {
  let caught: unknown = null
  try {
    await aPromise
  } catch (error) {
    caught = error
  }
  expect(isProjectStoreError(caught)).toBe(true)
  expect(isProjectStoreError(caught) ? caught.status : 0).toBe(aStatus)
  expect(isProjectStoreError(caught) ? caught.message : "").toContain(aFragment)
}

describe("копия проекта: «Сохранить как» (NP2.2 / NP-D4)", () => {
  test("документ, папка <slug'>-<hash8'>, секции, тень и журнал переезжают; tmp/ — нет", async () => {
    const fixture = await makeCopyFixture()
    const source = await seedSourceProject(fixture, "Исходник.gnaural")
    const target = join(fixture.filesDir, "Копия расписания.gnaural")

    const result = await fixture.store.copyProject(source.info.id, target)

    // Документ: тот же путь, что попросили, и те же байты.
    expect(result.path).toBe(target)
    expect(await readFile(target, "utf8")).toBe(COPY_SOURCE_XML)

    // Папка копии — по общему правилу идентичности, от НОВОГО пути.
    const copyDir = join(fixture.root, PROJECTS_DIR_NAME, projectDirName(target))
    expect(result.project.id).toBe(projectDirName(target))
    expect(result.project.dir).toBe(copyDir)
    expect(result.project.id).not.toBe(source.info.id)

    // project.scp.json копии смотрит на НОВЫЙ документ, секции перенесены целиком.
    const copied = await readProjectFile(copyDir, false)
    expect(copied?.source.path).toBe(target)
    expect(copied?.sections).toEqual({ gtrackLanes: { order: [2, 1] } })
    expect(result.project.sections).toEqual(["gtrackLanes"])
    expect(result.project.sourceStatus).toBe("ok")

    // Журнал копии читается и совпадает с исходным покоммитно (importLog хранит seq как есть).
    const copyLogDir = resolveProjectLogDir(copyDir)
    expect(await fixture.versionLog.listCommits(copyLogDir)).toEqual(await fixture.versionLog.listCommits(source.logDir))
    expect(await fixture.versionLog.getRefs(copyLogDir)).toEqual({ main: "c2", head: null, tags: {} })

    // Тень доехала и сходится с ДОКУМЕНТОМ КОПИИ — значит копия продолжает ту же работу, а не
    // перечеканивает точки заново (NP-D4).
    expect(existsSync(join(copyDir, SHADOW_FILE_NAME))).toBe(true)
    const shadow = await readScheduleShadow(copyDir, target)
    expect(shadow.matchesSource).toBe(true)
    expect(shadow.shadow?.schedule).toEqual({ points: ["p1", "p2"] })

    // tmp/ — единственное, что осталось дома (PTF-D1).
    expect(existsSync(join(source.info.dir, TEMP_DIR_NAME, "ignored.txt"))).toBe(true)
    expect(existsSync(join(copyDir, TEMP_DIR_NAME))).toBe(false)
  })

  test("исходный проект не меняется ни байтом: ни документ, ни папка, ни журнал", async () => {
    const fixture = await makeCopyFixture()
    const source = await seedSourceProject(fixture, "Неприкосновенный.gnaural")

    const documentBefore = await readFile(source.path, "utf8")
    const documentStatBefore = await stat(source.path)
    const treeBefore = await snapshotTree(source.info.dir)
    const commitsBefore = await fixture.versionLog.listCommits(source.logDir)
    const refsBefore = await fixture.versionLog.getRefs(source.logDir)

    const result = await fixture.store.copyProject(source.info.id, join(fixture.filesDir, "Побочная.gnaural"))

    // Копия ДЕЙСТВИТЕЛЬНО состоялась — иначе «исходник не тронут» выполнялось бы само собой.
    expect(existsSync(result.path)).toBe(true)
    expect(existsSync(join(result.project.dir, PROJECT_FILE_NAME))).toBe(true)
    expect(await readFile(source.path, "utf8")).toBe(documentBefore)
    expect((await stat(source.path)).mtimeMs).toBe(documentStatBefore.mtimeMs)
    expect(await snapshotTree(source.info.dir)).toEqual(treeBefore)
    expect(await fixture.versionLog.listCommits(source.logDir)).toEqual(commitsBefore)
    expect(await fixture.versionLog.getRefs(source.logDir)).toEqual(refsBefore)
  })

  test("копия — проект, заведённый СЕЙЧАС: createdAt свой, а не унаследованный", async () => {
    const fixture = await makeCopyFixture()
    const source = await seedSourceProject(fixture, "Старый.gnaural")

    // Дата в прошлом — иначе «свой» от «унаследованного» не отличить: обе в одной миллисекунде.
    const ancient = "2000-01-01T00:00:00.000Z"
    const data = await readProjectFile(source.info.dir, false)
    await writeProjectFile(source.info.dir, { ...(data as NonNullable<typeof data>), createdAt: ancient })

    const result = await fixture.store.copyProject(source.info.id, join(fixture.filesDir, "Новый.gnaural"))

    expect(result.project.createdAt).not.toBe(ancient)
    expect(result.project.createdAt).toBe(result.project.updatedAt)
    // А у исходника дата на месте: копия его не переписывает.
    expect((await readProjectFile(source.info.dir, false))?.createdAt).toBe(ancient)
  })

  test("клиент открывает копию штатно: openProject находит готовую папку, второй не заводит", async () => {
    const fixture = await makeCopyFixture()
    const source = await seedSourceProject(fixture, "Открываемый.gnaural")
    const target = join(fixture.filesDir, "Открываемая копия.gnaural")

    const result = await fixture.store.copyProject(source.info.id, target)
    const reopened = await fixture.store.openProject(result.path)

    expect(reopened.id).toBe(result.project.id)
    expect(reopened.dir).toBe(result.project.dir)
    expect(reopened.createdAt).toBe(result.project.createdAt)
    expect((await readdir(join(fixture.root, PROJECTS_DIR_NAME))).sort()).toEqual([source.info.id, result.project.id].sort())
  })

  test("журналы расходятся: шаг в копии не виден исходнику и наоборот", async () => {
    const fixture = await makeCopyFixture()
    const source = await seedSourceProject(fixture, "Разветвление.gnaural")
    const result = await fixture.store.copyProject(source.info.id, join(fixture.filesDir, "Ветка.gnaural"))
    const copyLogDir = resolveProjectLogDir(result.project.dir)

    await fixture.versionLog.append(
      copyLogDir,
      [{ cid: "c3-copy", parent: "c2", type: "delta", atMs: 30, payload: { note: "шаг в копии" } }],
      { advanceMain: true },
    )
    await fixture.versionLog.append(
      source.logDir,
      [{ cid: "c3-source", parent: "c2", type: "delta", atMs: 31, payload: { note: "шаг в исходнике" } }],
      { advanceMain: true },
    )

    expect((await fixture.versionLog.listCommits(copyLogDir)).map((aCommit) => aCommit.cid)).toEqual(["c1", "c2", "c3-copy"])
    expect((await fixture.versionLog.listCommits(source.logDir)).map((aCommit) => aCommit.cid)).toEqual(["c1", "c2", "c3-source"])
  })

  test("коллизия имени файла — 409, и на диске не изменилось ничего", async () => {
    const fixture = await makeCopyFixture()
    const source = await seedSourceProject(fixture, "Занятое имя.gnaural")
    const target = join(fixture.filesDir, "Уже есть.gnaural")
    await writeFile(target, "чужой файл", "utf8")

    const filesBefore = await snapshotTree(fixture.filesDir)
    const projectsBefore = await snapshotTree(join(fixture.root, PROJECTS_DIR_NAME))

    await expectStoreErrorMessage(fixture.store.copyProject(source.info.id, target), 409, "a file already exists")

    expect(await snapshotTree(fixture.filesDir)).toEqual(filesBefore)
    expect(await snapshotTree(join(fixture.root, PROJECTS_DIR_NAME))).toEqual(projectsBefore)
  })

  test("коллизия папки проекта (файла нет, а проект под это имя уже заведён) — 409", async () => {
    const fixture = await makeCopyFixture()
    const source = await seedSourceProject(fixture, "Донор.gnaural")
    const target = join(fixture.filesDir, "Призрак.gnaural")

    // Проект под этим путём уже существует, а документа под ним больше нет — ровно тот случай,
    // когда проверка «файла нет, значит свободно» пустила бы копию поверх чужой истории.
    await writeFile(target, "<gnaural/>", "utf8")
    const ghost = await fixture.store.openProject(target)
    await rm(target, { force: true })

    await expectStoreErrorMessage(fixture.store.copyProject(source.info.id, target), 409, "project folder")
    expect(existsSync(target)).toBe(false)
    expect(existsSync(join(ghost.dir, PROJECT_FILE_NAME))).toBe(true)
  })

  test("цель совпала с источником — 409, документ цел", async () => {
    const fixture = await makeCopyFixture()
    const source = await seedSourceProject(fixture, "Сам себе.gnaural")

    // Текст здесь ещё и отделяет РАННИЙ отказ по идентичности от позднего «файл уже есть» внутри
    // copyFileAtomic: без первого отказ был бы тем же 409, но уже после копирования во временный.
    await expectStoreErrorMessage(fixture.store.copyProject(source.info.id, source.path), 409, "onto itself")
    // Регистр пути не лазейка: идентичность проекта сворачивает регистр (PR-D2).
    if (foldsCase) await expectStoreErrorMessage(fixture.store.copyProject(source.info.id, source.path.toUpperCase()), 409, "onto itself")
    expect(await readFile(source.path, "utf8")).toBe(COPY_SOURCE_XML)
  })

  test("форма пути назначения: относительный, чужое расширение, имя с точки, пустой — 400", async () => {
    const fixture = await makeCopyFixture()
    const source = await seedSourceProject(fixture, "Форма.gnaural")

    for (const bad of [
      "относительный/путь.gnaural",
      "копия.gnaural",
      "",
      "   ",
      join(fixture.filesDir, "копия.txt"),
      join(fixture.filesDir, "копия"),
      join(fixture.filesDir, ".копия.gnaural"),
    ]) {
      await expectStoreError(fixture.store.copyProject(source.info.id, bad), 400)
    }

    expect(await snapshotTree(fixture.filesDir)).toEqual({ "Форма.gnaural": COPY_SOURCE_XML })
  })

  test("сбой на записи папки: копия откатывается, чужое содержимое каталога цело", async () => {
    const fixture = await makeCopyFixture()
    const source = await seedSourceProject(fixture, "Откат.gnaural")
    const target = join(fixture.filesDir, "Недоделанная.gnaural")

    // Занимаем путь будущей папки проекта ФАЙЛОМ: mkdir по нему не пройдёт, и запись
    // project.scp.json сорвётся уже после того, как документ копии лёг на диск.
    const targetDir = join(fixture.root, PROJECTS_DIR_NAME, projectDirName(target))
    await mkdir(join(fixture.root, PROJECTS_DIR_NAME), { recursive: true })
    await writeFile(targetDir, "чужое содержимое на месте папки", "utf8")

    let caught: unknown = null
    try {
      await fixture.store.copyProject(source.info.id, target)
    } catch (error) {
      caught = error
    }

    expect(caught).not.toBeNull()
    // Документ копии убран: половины «Сохранить как» на диске не остаётся.
    expect(existsSync(target)).toBe(false)
    // А то, что стояло тут до нас, откат не съел.
    expect(await readFile(targetDir, "utf8")).toBe("чужое содержимое на месте папки")
    // Исходник, как всегда, не тронут.
    expect(await readFile(source.path, "utf8")).toBe(COPY_SOURCE_XML)
    expect((await fixture.versionLog.listCommits(source.logDir)).length).toBe(2)
  })

  test("неизвестный проект — 404, негодный id — 400", async () => {
    const fixture = await makeCopyFixture()
    const target = join(fixture.filesDir, "Ничья.gnaural")

    await expectStoreError(fixture.store.copyProject("ghost-00000000", target), 404)
    await expectStoreError(fixture.store.copyProject("../escape", target), 400)
    expect(existsSync(target)).toBe(false)
  })

  test("документа исходника больше нет (sourceStatus: missing) — 404, копировать нечего", async () => {
    const fixture = await makeCopyFixture()
    const source = await seedSourceProject(fixture, "Исчезнувший.gnaural")
    await rm(source.path, { force: true })
    expect((await fixture.store.getProject(source.info.id))?.sourceStatus).toBe("missing")

    const target = join(fixture.filesDir, "Копия исчезнувшего.gnaural")
    await expectStoreError(fixture.store.copyProject(source.info.id, target), 404)
    expect(existsSync(target)).toBe(false)
    expect(existsSync(join(fixture.root, PROJECTS_DIR_NAME, projectDirName(target)))).toBe(false)
  })

  test("кириллица переживает копию: не-ASCII каталог назначения и имя файла (fpc-rtl-filesystem-codepage)", async () => {
    const fixture = await makeCopyFixture("проект-копия-")
    const source = await seedSourceProject(fixture, "Расписание для сна.gnaural")
    // Каталога назначения ещё нет — «Сохранить как» в documents/ (NP-D1) создаёт его по дороге.
    const target = join(fixture.filesDir, "Документы", "Расписание для сна (копия).gnaural")

    const result = await fixture.store.copyProject(source.info.id, target)

    expect(result.path).toBe(target)
    expect(await readFile(target, "utf8")).toBe(COPY_SOURCE_XML)
    expect(result.project.source.path).toBe(target)
    expect(result.project.sourceStatus).toBe("ok")
    // Байты пути не поехали: папка находится по тому же пути, что вернула ручка, и открывается.
    expect((await fixture.store.openProject(target)).id).toBe(result.project.id)
    expect((await fixture.versionLog.listCommits(resolveProjectLogDir(result.project.dir))).length).toBe(2)
    expect((await readScheduleShadow(result.project.dir, target)).matchesSource).toBe(true)
  })
})

describe.if(HAS_NONAME_EXE)("копия глазами движка (NP2.2, живой Gnaural.exe)", () => {
  test("копия noname под кириллическим именем проходит --validate-strict и --dump-schedule", async () => {
    const { root, store, versionLog, path } = await makeDefaultProjectFixture("проект-копия-exe-")
    const created = await store.createDefaultProject(NP_DEFAULTS)
    await versionLog.append(
      resolveProjectLogDir(created.project.dir),
      [{ cid: "c1", parent: null, type: "snapshot", atMs: 1, payload: { note: "снимок noname" } }],
      { advanceMain: true },
    )

    const target = join(root, "Документы", "Расписание для сна.gnaural")
    const result = await store.copyProject(created.project.id, target)

    expect(result.path).toBe(target)
    expect(await readFile(target, "utf8")).toBe(await readFile(path, "utf8"))

    // Замок шага: не-ASCII имя переживает копию — файл по этому пути читает не наш код, а движок.
    const validated = runGnaural(["--validate-strict", target])
    expect(validated.exitCode).toBe(0)
    expect(JSON.parse(validated.stdout) as unknown).toEqual({ ok: true, issues: [] })

    const dumped = runGnaural(["--dump-schedule", target])
    expect(dumped.exitCode).toBe(0)
    const dump = JSON.parse(dumped.stdout) as GnauralScheduleData
    expect(dump.title).toBe(NONAME_TITLE)
    expect(dump.totalTimeSec).toBe(NP_DEFAULTS.durationSec)
    expect(dump.voiceCount).toBe(1)

    // И журнал копии на месте — «работа продолжается в копии» (NP-D4).
    expect((await versionLog.listCommits(resolveProjectLogDir(result.project.dir))).map((aCommit) => aCommit.cid)).toEqual(["c1"])
  })
})

// --- new-project NP2.3 (NP-D5): «Переименовать» -----------------------------------------------
//
// Отличие от копии — в том, что остаётся ПОСЛЕ: старого пути больше нет. Поэтому замки тут не про
// «что доехало», а про две вещи, которые ломаются молча.
//
// ПЕРВАЯ — держатели старого пути. На Windows `fs.rename` папки, внутри которой открыт хоть один
// файл, отвечает EPERM (замерено пробой; сам документ при этом переименовывается свободно, даже
// когда на нём висит хэндл на чтение). Значит тест, который переименовывает «холодный» проект,
// не доказывает ничего: он зелен и на реализации без единого дренажа. Замок ниже держит файл
// журнала открытым В МОМЕНТ переименования и требует отказа 409 с кодом ОС и полного отката.
//
// ВТОРАЯ — состояние version-log в памяти. Оно ключуется каталогом и переезд папки переживает
// (F-0013). Поэтому «живой лог» в замке — не фигура речи: журнал наполняется ТЕМ ЖЕ стором,
// который передан проектному, и после переименования проверяется, что старый ключ забыт, а новый
// читается и дописывается.

const renameFixture = async (aPrefix?: string): Promise<CopyFixture> => makeCopyFixture(aPrefix)

describe("переименование проекта (NP2.3 / NP-D5)", () => {
  test("лог живой в момент переименования: старой папки нет, журнал читается и пишется из новой", async () => {
    const fixture = await renameFixture()
    const source = await seedSourceProject(fixture, "Старое имя.gnaural")
    // Состояние журнала поднято в память тем же стором, что передан проектному, — это и есть
    // «лог открыт»: после переезда папки кэш по СТАРОМУ каталогу обязан быть забыт (F-0013).
    const commitsBefore = await fixture.versionLog.listCommits(source.logDir)
    const refsBefore = await fixture.versionLog.getRefs(source.logDir)

    const result = await fixture.store.renameProject(source.info.id, "Новое имя.gnaural")

    const newPath = join(fixture.filesDir, "Новое имя.gnaural")
    expect(result.path).toBe(newPath)
    expect(existsSync(source.path)).toBe(false)
    expect(await readFile(newPath, "utf8")).toBe(COPY_SOURCE_XML)

    // Папка переехала под новый детерминированный id, старой не осталось ни следа.
    expect(result.project.id).toBe(projectDirName(newPath))
    expect(result.project.dir).toBe(join(fixture.root, PROJECTS_DIR_NAME, projectDirName(newPath)))
    expect(existsSync(source.info.dir)).toBe(false)
    expect(await readdir(join(fixture.root, PROJECTS_DIR_NAME))).toEqual([result.project.id])

    // Это ТОТ ЖЕ проект: дата рождения, секции, тень и tmp/ на месте, source.path — новый.
    expect(result.project.createdAt).toBe(source.info.createdAt)
    expect(result.project.sections).toEqual(["gtrackLanes"])
    expect((await readProjectFile(result.project.dir, false))?.source.path).toBe(newPath)
    expect((await readProjectFile(result.project.dir, false))?.sections).toEqual({ gtrackLanes: { order: [2, 1] } })
    expect((await readScheduleShadow(result.project.dir, newPath)).matchesSource).toBe(true)
    expect(existsSync(join(result.project.dir, TEMP_DIR_NAME, "ignored.txt"))).toBe(true)

    // Журнал читается ИЗ НОВОЙ папки тем же живым стором и продолжается дальше.
    const newLogDir = resolveProjectLogDir(result.project.dir)
    expect(await fixture.versionLog.listCommits(newLogDir)).toEqual(commitsBefore)
    expect(await fixture.versionLog.getRefs(newLogDir)).toEqual(refsBefore)
    const appended = await fixture.versionLog.append(
      newLogDir,
      [{ cid: "c3", parent: "c2", type: "delta", atMs: 30, payload: { note: "после переименования" } }],
      { advanceMain: true },
    )
    expect(appended.rejectedFrom).toBeNull()

    // А старый каталог журнала не просто пуст — он ЗАБЫТ: продолжение по памяти отвергается.
    expect(await fixture.versionLog.listCommits(source.logDir)).toEqual([])
    const orphan = await fixture.versionLog.append(
      source.logDir,
      [{ cid: "c4", parent: "c2", type: "delta", atMs: 40, payload: { note: "по старому каталогу" } }],
      { advanceMain: true },
    )
    expect(orphan.rejectedFrom).toBe("c4")
  })

  test("по старому пути — явный отказ, а не молчание: 404 у openProject и null у getProject", async () => {
    const fixture = await renameFixture()
    const source = await seedSourceProject(fixture, "Был тут.gnaural")

    const result = await fixture.store.renameProject(source.info.id, "Стал там.gnaural")

    // Между переименованием и клиентским переоткрытием любой запрос по старому пути обязан
    // получить отказ (риск NP-D5): документа там нет, и проект под старым id тоже.
    await expectStoreError(fixture.store.openProject(source.path), 404)
    expect(await fixture.store.getProject(source.info.id)).toBeNull()

    // А по новому — штатное открытие БЕЗ второго проекта: клиент переоткрывает именно так.
    const reopened = await fixture.store.openProject(result.path)
    expect(reopened.id).toBe(result.project.id)
    expect(reopened.createdAt).toBe(source.info.createdAt)
    expect(await readdir(join(fixture.root, PROJECTS_DIR_NAME))).toEqual([result.project.id])
  })

  test.if(onWindows)("ЗАМОК: открытый файл журнала держит папку — 409 с кодом ОС и полный откат", async () => {
    const fixture = await renameFixture()
    const source = await seedSourceProject(fixture, "Занятый.gnaural")

    const segmentName = (await readdir(source.logDir)).find((aName) => aName.startsWith("seg-"))
    expect(segmentName).toBeDefined()
    // Ровно тот держатель, о котором шаг (2) NP-D5: незакрытый хэндл ВНУТРИ папки проекта.
    const handle = openSync(join(source.logDir, segmentName as string), "r")

    const filesBefore = await snapshotTree(fixture.filesDir)
    const projectsBefore = await snapshotTree(join(fixture.root, PROJECTS_DIR_NAME))

    try {
      let caught: unknown = null
      try {
        await fixture.store.renameProject(source.info.id, "Свободный.gnaural")
      } catch (error) {
        caught = error
      }

      expect(isProjectStoreError(caught)).toBe(true)
      expect(isProjectStoreError(caught) ? caught.status : 0).toBe(409)
      // Код ОС в тексте — единственное, чем клиент объяснит владельцу, что файл кем-то занят.
      expect(isProjectStoreError(caught) ? caught.message : "").toMatch(/\((EPERM|EBUSY|EACCES|ENOTEMPTY)\)/)

      // Документ переименовать успели (хэндл на нём не висит) — значит проверяется именно ОТКАТ:
      // без него на диске осталась бы половина операции, новое имя файла при старой папке.
      expect(await snapshotTree(fixture.filesDir)).toEqual(filesBefore)
      expect(await snapshotTree(join(fixture.root, PROJECTS_DIR_NAME))).toEqual(projectsBefore)
      expect(existsSync(source.path)).toBe(true)
      expect(existsSync(join(fixture.filesDir, "Свободный.gnaural"))).toBe(false)
      // Отказ не стоил владельцу истории.
      expect((await fixture.versionLog.listCommits(source.logDir)).length).toBe(2)
    } finally {
      closeSync(handle)
    }

    // Держателя не стало — та же ручка проходит. (НЕГАТИВНАЯ половина замка: красный выше обязан
    // объясняться ТОЛЬКО открытым хэндлом, а не самим именем или состоянием стора.)
    const result = await fixture.store.renameProject(source.info.id, "Свободный.gnaural")
    expect(result.path).toBe(join(fixture.filesDir, "Свободный.gnaural"))
    expect((await fixture.versionLog.listCommits(resolveProjectLogDir(result.project.dir))).length).toBe(2)
  })

  test("хук beforeRename зовут РОВНО ОДИН РАЗ, со старым путём и ДО первого rename", async () => {
    const fixture = await renameFixture()
    const source = await seedSourceProject(fixture, "С хуком.gnaural")
    const newPath = join(fixture.filesDir, "После хука.gnaural")

    // Шпион смотрит на ДИСК: «до первого rename» — это не про порядок строк в коде, а про то, что
    // в момент вызова старый документ и старая папка ещё на своих местах.
    const calls: Array<Record<string, unknown>> = []
    const result = await fixture.store.renameProject(source.info.id, "После хука.gnaural", {
      beforeRename: async (aOldPath) => {
        calls.push({
          path: aOldPath,
          oldDocumentThere: existsSync(aOldPath),
          oldDirThere: existsSync(source.info.dir),
          newDocumentAbsent: !existsSync(newPath),
        })
      },
    })

    expect(calls).toEqual([
      { path: source.path, oldDocumentThere: true, oldDirThere: true, newDocumentAbsent: true },
    ])
    expect(result.path).toBe(newPath)
  })

  test("отказ не стоит владельцу сессии: при негодном имени, коллизии и чужом id хук не зовут вовсе", async () => {
    const fixture = await renameFixture()
    const source = await seedSourceProject(fixture, "Без хука.gnaural")
    await writeFile(join(fixture.filesDir, "Занято.gnaural"), "чужой файл", "utf8")

    let calls = 0
    const hooks = { beforeRename: async (): Promise<void> => { calls += 1 } }

    await expectStoreError(fixture.store.renameProject(source.info.id, "имя.txt", hooks), 400)
    await expectStoreError(fixture.store.renameProject(source.info.id, "Занято.gnaural", hooks), 409)
    await expectStoreError(fixture.store.renameProject(source.info.id, "Без хука.gnaural", hooks), 409)
    await expectStoreError(fixture.store.renameProject("ghost-00000000", "Любое.gnaural", hooks), 404)
    await expectStoreError(fixture.store.renameProject("../escape", "Любое.gnaural", hooks), 400)

    // Хук останавливает воспроизведение и снимает вотчер — платить этим за отказ нельзя.
    expect(calls).toBe(0)
  })

  test("документа исходника больше нет (sourceStatus: missing) — 404, переименовывать нечего", async () => {
    const fixture = await renameFixture()
    const source = await seedSourceProject(fixture, "Исчезнувший.gnaural")
    await rm(source.path, { force: true })
    expect((await fixture.store.getProject(source.info.id))?.sourceStatus).toBe("missing")

    await expectStoreError(fixture.store.renameProject(source.info.id, "Новый.gnaural"), 404)
    expect(existsSync(join(fixture.filesDir, "Новый.gnaural"))).toBe(false)
    expect(existsSync(join(source.info.dir, PROJECT_FILE_NAME))).toBe(true)
  })

  test("коллизии — 409 без единого изменения на диске", async () => {
    const fixture = await renameFixture()
    const source = await seedSourceProject(fixture, "Донор.gnaural")

    // (1) на месте нового имени уже лежит чужой файл.
    await writeFile(join(fixture.filesDir, "Уже есть.gnaural"), "чужой файл", "utf8")
    // (2) файла нет, но проект под это имя уже заведён — случай, когда проверка «файла нет, значит
    // свободно» увела бы папку поверх чужой истории.
    const ghostPath = join(fixture.filesDir, "Призрак.gnaural")
    await writeFile(ghostPath, "<gnaural/>", "utf8")
    const ghost = await fixture.store.openProject(ghostPath)
    await rm(ghostPath, { force: true })

    const filesBefore = await snapshotTree(fixture.filesDir)
    const projectsBefore = await snapshotTree(join(fixture.root, PROJECTS_DIR_NAME))

    await expectStoreErrorMessage(fixture.store.renameProject(source.info.id, "Уже есть.gnaural"), 409, "a file already exists")
    await expectStoreErrorMessage(fixture.store.renameProject(source.info.id, "Призрак.gnaural"), 409, "project folder")
    // (3) то же имя — переименовывать нечего, и это не «успех, при котором ничего не случилось».
    await expectStoreErrorMessage(fixture.store.renameProject(source.info.id, "Донор.gnaural"), 409, "onto itself")

    expect(await snapshotTree(fixture.filesDir)).toEqual(filesBefore)
    expect(await snapshotTree(join(fixture.root, PROJECTS_DIR_NAME))).toEqual(projectsBefore)
    expect(existsSync(join(ghost.dir, PROJECT_FILE_NAME))).toBe(true)
  })

  test("форма newName: путь, `..`, скрытое имя, чужое расширение, запрещённый символ, хвостовые точка и пробел, пустое, длинное — 400", async () => {
    const fixture = await renameFixture()
    const source = await seedSourceProject(fixture, "Форма.gnaural")
    const filesBefore = await snapshotTree(fixture.filesDir)

    for (const bad of [
      "",
      "   ",
      "под/каталог.gnaural",
      "..",
      "../выход.gnaural",
      "две..точки.gnaural",
      ".скрытый.gnaural",
      "имя.txt",
      "имя",
      "имя.gnaural ",
      "имя.gnaural.",
      `${"я".repeat(250)}.gnaural`,
      ...(onWindows ? ["под\\каталог.gnaural", "..\\выход.gnaural", 'имя"кавычка.gnaural', "имя?знак.gnaural", "имя|труба.gnaural"] : []),
    ]) {
      await expectStoreError(fixture.store.renameProject(source.info.id, bad), 400)
    }

    expect(await snapshotTree(fixture.filesDir)).toEqual(filesBefore)
  })

  test.if(foldsCase)("смена ТОЛЬКО регистра — законное переименование: файл переименован, папка та же (PR-D2)", async () => {
    const fixture = await renameFixture()
    const source = await seedSourceProject(fixture, "тихий вечер.gnaural")
    const newPath = join(fixture.filesDir, "Тихий Вечер.gnaural")

    const result = await fixture.store.renameProject(source.info.id, "Тихий Вечер.gnaural")

    // Файл на диске действительно называется по-новому (NTFS такое переименование делает).
    expect(await readdir(fixture.filesDir)).toEqual(["Тихий Вечер.gnaural"])
    expect(result.path).toBe(newPath)
    expect(result.project.source.path).toBe(newPath)
    // А идентичность регистр сворачивает — id, папка и журнал остались на месте, никуда не ехали.
    expect(result.project.id).toBe(source.info.id)
    expect(result.project.dir).toBe(source.info.dir)
    expect(result.project.createdAt).toBe(source.info.createdAt)
    expect((await fixture.versionLog.listCommits(source.logDir)).length).toBe(2)
    expect((await fixture.store.openProject(newPath)).id).toBe(source.info.id)
  })

  test("кириллица переживает переименование: и каталог, и оба имени (fpc-rtl-filesystem-codepage)", async () => {
    const fixture = await renameFixture("проект-переименование-")
    const source = await seedSourceProject(fixture, "Расписание для сна.gnaural")

    const result = await fixture.store.renameProject(source.info.id, "Расписание для сна (вечер).gnaural")

    const newPath = join(fixture.filesDir, "Расписание для сна (вечер).gnaural")
    expect(result.path).toBe(newPath)
    // Байты пути не поехали: папка находится по тому же пути, что вернула ручка, и открывается.
    expect(await readFile(newPath, "utf8")).toBe(COPY_SOURCE_XML)
    expect((await fixture.store.openProject(newPath)).id).toBe(result.project.id)
    expect((await fixture.versionLog.listCommits(resolveProjectLogDir(result.project.dir))).length).toBe(2)
    expect((await readScheduleShadow(result.project.dir, newPath)).matchesSource).toBe(true)
  })

  test("правка секции, поставленная перед переименованием, не теряется", async () => {
    const fixture = await renameFixture()
    const source = await seedSourceProject(fixture, "Гонка.gnaural")

    // putSection и renameProject встают в ОДНУ очередь по id проекта; переименование переписывает
    // project.scp.json целиком, и снимок, снятый до очереди, стёр бы эту правку.
    const put = fixture.store.putSection(source.info.id, "gtrackLanes", { order: [9, 9, 9] })
    const renamed = fixture.store.renameProject(source.info.id, "После гонки.gnaural")
    await put
    const result = await renamed

    expect((await readProjectFile(result.project.dir, false))?.sections).toEqual({ gtrackLanes: { order: [9, 9, 9] } })
  })
})

describe("переименование: том и отказы fs.rename (NP2.3 / NP-D5)", () => {
  test.if(onWindows)("assertSameVolume: разные корни — отказ с EXDEV в тексте; тот же корень в другом регистре — ок", () => {
    let caught: unknown = null
    try {
      assertSameVolume(join("C:", "a", "x.gnaural"), join("D:", "b", "y.gnaural"))
    } catch (error) {
      caught = error
    }
    expect(isProjectStoreError(caught)).toBe(true)
    expect(isProjectStoreError(caught) ? caught.status : 0).toBe(409)
    expect(isProjectStoreError(caught) ? caught.message : "").toContain("EXDEV")

    // Регистр буквы диска — не другой том. Корень считается через path.parse, а НЕ через realpath:
    // асинхронный fs.realpath("D:\\") на Windows срезает разделитель корня диска.
    expect(() => assertSameVolume(join("C:", "a", "x.gnaural"), join("c:", "a", "y.gnaural"))).not.toThrow()
    expect(() => assertSameVolume(join("C:", "a", "x.gnaural"), join("C:", "b", "y.gnaural"))).not.toThrow()
  })

  test("mapRenameError: EXDEV и занятость — 409 с кодом; чужая ошибка проходит насквозь", () => {
    for (const [code, fragment] of [["EXDEV", "EXDEV"], ["EPERM", "(EPERM)"], ["EBUSY", "(EBUSY)"]] as const) {
      let caught: unknown = null
      try {
        mapRenameError(Object.assign(new Error("rename failed"), { code }), "the project folder")
      } catch (error) {
        caught = error
      }
      expect(isProjectStoreError(caught)).toBe(true)
      expect(isProjectStoreError(caught) ? caught.status : 0).toBe(409)
      expect(isProjectStoreError(caught) ? caught.message : "").toContain(fragment)
    }

    // Всё, что не про занятость и не про том, — не наш 409: пусть доедет как есть.
    const foreign = Object.assign(new Error("boom"), { code: "ENOSPC" })
    expect(() => mapRenameError(foreign, "the project folder")).toThrow(foreign)
  })
})

describe.if(HAS_NONAME_EXE)("переименование глазами движка (NP2.3, живой Gnaural.exe)", () => {
  test("переименованный noname проходит --validate-strict и --dump-schedule по НОВОМУ пути", async () => {
    const { store, versionLog, path } = await makeDefaultProjectFixture("проект-переименование-exe-")
    const created = await store.createDefaultProject(NP_DEFAULTS)
    await versionLog.append(
      resolveProjectLogDir(created.project.dir),
      [{ cid: "c1", parent: null, type: "snapshot", atMs: 1, payload: { note: "снимок noname" } }],
      { advanceMain: true },
    )
    const before = await readFile(path, "utf8")

    const result = await store.renameProject(created.project.id, "Расписание для сна.gnaural")

    expect(result.path).toBe(join(dirname(path), "Расписание для сна.gnaural"))
    expect(existsSync(path)).toBe(false)
    expect(await readFile(result.path, "utf8")).toBe(before)

    // Замок шага: документ по НОВОМУ (не-ASCII) пути читает не наш код, а движок.
    const validated = runGnaural(["--validate-strict", result.path])
    expect(validated.exitCode).toBe(0)
    expect(JSON.parse(validated.stdout) as unknown).toEqual({ ok: true, issues: [] })

    const dumped = runGnaural(["--dump-schedule", result.path])
    expect(dumped.exitCode).toBe(0)
    const dump = JSON.parse(dumped.stdout) as GnauralScheduleData
    expect(dump.title).toBe(NONAME_TITLE)
    expect(dump.totalTimeSec).toBe(NP_DEFAULTS.durationSec)

    // И журнал переехал вместе с проектом — работа продолжается под новым именем (NP-D5).
    expect((await versionLog.listCommits(resolveProjectLogDir(result.project.dir))).map((aCommit) => aCommit.cid)).toEqual(["c1"])
  })
})

// Порядок шага (2) NP-D5 не виден ни по диску, ни по итогу: и дренаж, и забывание кэша делают
// ровно то, чего «не случилось». Поэтому замок смотрит на САМИ ВЫЗОВЫ стора журналов — прокси
// записывает каждый и отмечает, лежит ли старый документ на своём месте В ЭТОТ МОМЕНТ. Так
// «дренировали до переименования» и «забыли после» становятся утверждениями о факте, а не о коде.
describe("переименование: порядок работы со стором журналов (NP2.3 / NP-D5, шаг 2)", () => {
  test("quiesce зовут ОДИН раз до первого rename, forget — оба каталога после него", async () => {
    const root = resolve(await makeFixtureDir())
    const filesDir = resolve(await makeFixtureDir())
    const sourcePath = join(filesDir, "Порядок.gnaural")
    const versionLog = createVersionLogStore()

    const trace: string[] = []
    const traced = new Proxy(versionLog, {
      get(aTarget, aProp) {
        const value = Reflect.get(aTarget, aProp, aTarget) as unknown
        if (typeof value !== "function") {
          return value
        }

        return (...aArgs: unknown[]): unknown => {
          if (aProp === "quiesce" || aProp === "forget") {
            const when = existsSync(sourcePath) ? "before-rename" : "after-rename"
            trace.push(`${String(aProp)} ${basename(String(aArgs[0]))} ${when}`)
          }
          return (value as (...aInner: unknown[]) => unknown).apply(aTarget, aArgs)
        }
      },
    }) as VersionLogStore

    const store = createProjectStore({ resolveUserDataRoot: () => root, versionLog: traced })
    await writeFile(sourcePath, COPY_SOURCE_XML, "utf8")
    const opened = await store.openProject(sourcePath)
    await versionLog.append(
      resolveProjectLogDir(opened.dir),
      [{ cid: "c1", parent: null, type: "snapshot", atMs: 10, payload: { note: "снимок" } }],
      { advanceMain: true },
    )
    trace.length = 0

    await store.renameProject(opened.id, "Порядок новый.gnaural")

    // Дренаж — ровно один и по СТАРОМУ каталогу, пока старый документ ещё на месте. Забывание —
    // по обоим концам переезда и уже после него: старый ключ иначе продолжил бы журнал по памяти
    // (F-0013), а под новым мог остаться кэш прежнего жильца этого id.
    expect(trace).toEqual([
      `quiesce ${UNDO_LOG_DIR_NAME} before-rename`,
      `forget ${UNDO_LOG_DIR_NAME} after-rename`,
      `forget ${UNDO_LOG_DIR_NAME} after-rename`,
    ])
  })
})

// --- QF3 (F-0067): одно правило имени Windows у «Переименовать», «Сохранить как» и «Создать папку» ---

/** Имена устройств, которые отвергает общее правило имени (local-name-rule.ts). Списком ЗДЕСЬ,
 *  а не импортом серверной константы: замок обязан покраснеть, если имя из того списка пропадёт. */
const WINDOWS_DEVICE_NAMES: readonly string[] = [
  "CON", "PRN", "AUX", "NUL",
  ...Array.from({ length: 10 }, (_unused, aIndex) => `COM${aIndex}`),
  ...Array.from({ length: 10 }, (_unused, aIndex) => `LPT${aIndex}`),
]

/** Каждое имя устройства — в трёх видах: как набрали, строчными и со вторым расширением (Windows
 *  смотрит на имя ДО ПЕРВОЙ точки, так судит и правило). */
const DEVICE_FILE_NAMES: readonly string[] = WINDOWS_DEVICE_NAMES.flatMap((aDevice) => [
  `${aDevice}.gnaural`,
  `${aDevice.toLowerCase()}.gnaural`,
  `${aDevice}.backup.gnaural`,
])

/** Отказ ручки или его отсутствие — одной строкой, чтобы красное называло имя, а не номер итерации. */
const storeOutcome = async (aRun: () => Promise<{ readonly path: string }>): Promise<string> => {
  try {
    return `ПРИНЯТО ${(await aRun()).path}`
  } catch (error) {
    return isProjectStoreError(error) ? String(error.status) : `${String(error)}`
  }
}

describe.if(process.platform === "win32")("имя устройства Windows: отказ у «Переименовать» и «Сохранить как» (QF3 / F-0067)", () => {
  test("rename: КАЖДОЕ имя устройства — 400, документ и папка проекта на месте", async () => {
    const fixture = await renameFixture()
    const source = await seedSourceProject(fixture, "Устройство.gnaural")
    const filesBefore = await snapshotTree(fixture.filesDir)
    const projectsBefore = await snapshotTree(join(fixture.root, PROJECTS_DIR_NAME))

    const notRefused: string[] = []
    for (const name of DEVICE_FILE_NAMES) {
      const outcome = await storeOutcome(() => fixture.store.renameProject(source.info.id, name))
      if (outcome !== "400") {
        notRefused.push(`${name} → ${outcome}`)
        // Принятое переименование возвращается назад — иначе следующее имя мерилось бы на проекте,
        // которого под этим id уже нет, и красное было бы не о том.
        if (outcome.startsWith("ПРИНЯТО")) {
          await fixture.store.renameProject((await fixture.store.openProject(outcome.slice("ПРИНЯТО ".length))).id, "Устройство.gnaural")
        }
      }
    }

    expect(notRefused).toEqual([])
    expect(await snapshotTree(fixture.filesDir)).toEqual(filesBefore)
    expect(await snapshotTree(join(fixture.root, PROJECTS_DIR_NAME))).toEqual(projectsBefore)
  })

  test("copy: КАЖДОЕ имя устройства — 400 и как имя копии, и как папка на её пути; на диске ничего", async () => {
    const fixture = await makeCopyFixture()
    const source = await seedSourceProject(fixture, "Источник.gnaural")
    const filesBefore = await snapshotTree(fixture.filesDir)
    const projectsBefore = await snapshotTree(join(fixture.root, PROJECTS_DIR_NAME))

    const notRefused: string[] = []
    for (const name of DEVICE_FILE_NAMES) {
      const outcome = await storeOutcome(() => fixture.store.copyProject(source.info.id, join(fixture.filesDir, name)))
      if (outcome !== "400") notRefused.push(`${name} → ${outcome}`)
    }
    // Папку на пути копия СОЗДАЁТ сама (copyFileAtomic → mkdir recursive): «CON» стал бы папкой,
    // которую обычная программа не откроет, — ровно то, от чего правило бережёт «Создать папку».
    for (const device of WINDOWS_DEVICE_NAMES) {
      const target = join(fixture.filesDir, device, "Копия.gnaural")
      const outcome = await storeOutcome(() => fixture.store.copyProject(source.info.id, target))
      if (outcome !== "400") notRefused.push(`${device}\\Копия.gnaural → ${outcome}`)
    }

    expect(notRefused).toEqual([])
    expect(await snapshotTree(fixture.filesDir)).toEqual(filesBefore)
    expect(await readdir(fixture.filesDir)).toEqual(["Источник.gnaural"])
    expect(await snapshotTree(join(fixture.root, PROJECTS_DIR_NAME))).toEqual(projectsBefore)
  })

  test("правило ОДНО: что отвергает «Создать папку», то отвергают rename и copy — и ничего не остаётся на диске", async () => {
    const fixture = await makeCopyFixture()
    const source = await seedSourceProject(fixture, "Правило.gnaural")
    const filesBefore = await snapshotTree(fixture.filesDir)

    // Не только имена устройств: «a:b» на HEAD доезжал до rename копии голым EINVAL (500) и оставлял
    // на диске файл «.a» (поток NTFS), управляющий символ — голым ENOENT (замерено пробой QF3).
    const names = ["CON.gnaural", "nul.x.gnaural", "a:b.gnaural", "a<b.gnaural", "a*b.gnaural", `ctl${String.fromCharCode(1)}.gnaural`]
    // Предпосылка: правило «Создать папку» каждое из них действительно отвергает.
    expect(names.filter((aName) => localFolderNameProblem(aName) === null)).toEqual([])

    // По одному, не параллельно: на коде без правила принятое переименование увело бы документ из-под
    // соседней копии, и красное говорило бы о гонке, а не о правиле.
    const notRefused: string[] = []
    for (const name of names) {
      const copy = await storeOutcome(() => fixture.store.copyProject(source.info.id, join(fixture.filesDir, name)))
      if (copy !== "400") notRefused.push(`copy ${JSON.stringify(name)} → ${copy}`)
      const rename = await storeOutcome(() => fixture.store.renameProject(source.info.id, name))
      if (rename !== "400") notRefused.push(`rename ${JSON.stringify(name)} → ${rename}`)
    }

    // Папки на пути копии — тем же правилом: хвостовые точку и пробел Win32 молча срезал бы.
    const folders = ["Хвост.", "Пробел ", "NUL"]
    expect(folders.filter((aFolder) => localFolderNameProblem(aFolder) === null)).toEqual([])
    for (const folder of folders) {
      const copy = await storeOutcome(() => fixture.store.copyProject(source.info.id, join(fixture.filesDir, folder, "Копия.gnaural")))
      if (copy !== "400") notRefused.push(`copy ${JSON.stringify(folder)}\\Копия.gnaural → ${copy}`)
    }
    expect(notRefused).toEqual([])

    expect(await snapshotTree(fixture.filesDir)).toEqual(filesBefore)
    expect(await readdir(fixture.filesDir)).toEqual(["Правило.gnaural"])
  })

  test("обычные имена, ПОХОЖИЕ на устройства, проходят и rename, и copy (у замка есть «да»)", async () => {
    const fixture = await renameFixture()
    const source = await seedSourceProject(fixture, "Похожее.gnaural")

    let id = source.info.id
    for (const name of ["CONSOLE.gnaural", "COM10.gnaural", "Nullable.gnaural", "LPT.gnaural", "aux-трек.gnaural", "Приор PRN.gnaural"]) {
      const renamed = await fixture.store.renameProject(id, name)
      expect(renamed.path).toBe(join(fixture.filesDir, name))
      expect(existsSync(renamed.path)).toBe(true)
      id = renamed.project.id
    }

    const copied = await fixture.store.copyProject(id, join(fixture.filesDir, "COM10", "LPT10.gnaural"))
    expect(await readFile(copied.path, "utf8")).toBe(COPY_SOURCE_XML)
    const copiedFlat = await fixture.store.copyProject(id, join(fixture.filesDir, "CONSOLE копия.gnaural"))
    expect(existsSync(copiedFlat.path)).toBe(true)
  })
})

// --- QF3 (F-0071): забор песочницы HK_WRITE_FENCE у «Сохранить как» и «Переименовать» ------------

interface FencedFixture extends CopyFixture {
  /** Каталог ВНЕ забора — соседний временный, как «outside-fence» песочницы NP7.2. */
  readonly outsideDir: string
}

/** Забор — `filesDir` (как HK_WRITE_FENCE = <песочница>\files); корень данных — отдельно, как в
 *  песочнице до переноса его внутрь. `aFence: null` — забора нет; "" — пустая переменная. */
const makeFencedFixture = async (aFence: "files" | "" | null): Promise<FencedFixture> => {
  const root = resolve(await makeFixtureDir("qf3-fence-root-"))
  const filesDir = resolve(await makeFixtureDir("qf3-fence-files-"))
  const outsideDir = resolve(await makeFixtureDir("qf3-fence-outside-"))
  const versionLog = createVersionLogStore()
  const writeFenceRoot = aFence === "files" ? filesDir : aFence === "" ? "" : undefined
  return {
    root, filesDir, outsideDir, versionLog,
    store: createProjectStore({ resolveUserDataRoot: () => root, versionLog, writeFenceRoot }),
  }
}

/** Документ ВНЕ забора, открытый штатно: openProject забора не спрашивает (документ он не пишет). */
const openOutsideDocument = async (aFixture: FencedFixture, aName: string): Promise<{ readonly path: string; readonly info: ProjectInfo }> => {
  const path = join(aFixture.outsideDir, aName)
  await writeFile(path, COPY_SOURCE_XML, "utf8")
  return { path, info: await aFixture.store.openProject(path) }
}

const caughtStoreError = async (aPromise: Promise<unknown>): Promise<{ readonly status: number; readonly message: string }> => {
  try {
    await aPromise
  } catch (error) {
    if (isProjectStoreError(error)) return { status: error.status, message: error.message }
    return { status: 0, message: String(error) }
  }
  return { status: 200, message: "ПРИНЯТО" }
}

describe("забор песочницы HK_WRITE_FENCE у «Сохранить как» и «Переименовать» (QF3 / F-0071)", () => {
  test("copy ВНЕ забора — 403 до первой записи: ни файла, ни папки проекта; ВНУТРИ — копия ложится", async () => {
    const fixture = await makeFencedFixture("files")
    const source = await seedSourceProject(fixture, "В заборе.gnaural")
    const projectsBefore = await snapshotTree(join(fixture.root, PROJECTS_DIR_NAME))

    const outside = await caughtStoreError(fixture.store.copyProject(source.info.id, join(fixture.outsideDir, "Наружу.gnaural")))
    expect(outside.status).toBe(403)
    // Даже папку на пути наружу копия не создаёт: отказ раньше mkdir recursive.
    const deep = await caughtStoreError(fixture.store.copyProject(source.info.id, join(fixture.outsideDir, "новая", "Наружу.gnaural")))
    expect(deep.status).toBe(403)
    expect(await readdir(fixture.outsideDir)).toEqual([])
    expect(await snapshotTree(join(fixture.root, PROJECTS_DIR_NAME))).toEqual(projectsBefore)

    // Teeth: тот же стор, тот же проект — внутри забора (и в новой папке внутри) копия ложится.
    const inside = await fixture.store.copyProject(source.info.id, join(fixture.filesDir, "новая", "Внутри.gnaural"))
    expect(await readFile(inside.path, "utf8")).toBe(COPY_SOURCE_XML)
  })

  test("rename документа ВНЕ забора — 403 ДО хука: сессия владельца не остановлена, документ на месте", async () => {
    const fixture = await makeFencedFixture("files")
    const outside = await openOutsideDocument(fixture, "Чужой.gnaural")
    const projectsBefore = await snapshotTree(join(fixture.root, PROJECTS_DIR_NAME))

    let hookCalls = 0
    const refused = await caughtStoreError(fixture.store.renameProject(outside.info.id, "Переименованный.gnaural", {
      beforeRename: async () => {
        hookCalls += 1
      },
    }))
    expect(refused.status).toBe(403)
    expect(hookCalls).toBe(0)
    expect(await readdir(fixture.outsideDir)).toEqual(["Чужой.gnaural"])
    expect(await snapshotTree(join(fixture.root, PROJECTS_DIR_NAME))).toEqual(projectsBefore)

    // Teeth: документ ВНУТРИ забора тот же стор переименовывает штатно.
    const source = await seedSourceProject(fixture, "Свой.gnaural")
    const renamed = await fixture.store.renameProject(source.info.id, "Свой новый.gnaural")
    expect(renamed.path).toBe(join(fixture.filesDir, "Свой новый.gnaural"))
    expect(existsSync(source.path)).toBe(false)
  })

  test("ссылка внутри забора, ведущая наружу (junction, вне Windows — символическая), — тоже вне забора", async () => {
    const fixture = await makeFencedFixture("files")
    const link = join(fixture.filesDir, "ссылка")
    await symlink(fixture.outsideDir, link, "junction")
    const source = await seedSourceProject(fixture, "Источник.gnaural")

    const copied = await caughtStoreError(fixture.store.copyProject(source.info.id, join(link, "Через ссылку.gnaural")))
    expect(copied.status).toBe(403)
    expect(await readdir(fixture.outsideDir)).toEqual([])

    // Документ, лежащий снаружи, но открытый через ссылку, — тоже снаружи.
    await writeFile(join(fixture.outsideDir, "Снаружи.gnaural"), COPY_SOURCE_XML, "utf8")
    const viaLink = await fixture.store.openProject(join(link, "Снаружи.gnaural"))
    const renamed = await caughtStoreError(fixture.store.renameProject(viaLink.id, "Снаружи новый.gnaural"))
    expect(renamed.status).toBe(403)
    expect(await readdir(fixture.outsideDir)).toEqual(["Снаружи.gnaural"])
  })

  test("без забора (переменной нет или она пуста) copy и rename пишут куда угодно, как до QF3", async () => {
    for (const fence of [null, ""] as const) {
      const fixture = await makeFencedFixture(fence)
      const source = await seedSourceProject(fixture, "Источник.gnaural")

      const copied = await fixture.store.copyProject(source.info.id, join(fixture.outsideDir, "Копия.gnaural"))
      expect(await readFile(copied.path, "utf8")).toBe(COPY_SOURCE_XML)

      const outside = await openOutsideDocument(fixture, "Чужой.gnaural")
      const renamed = await fixture.store.renameProject(outside.info.id, "Чужой новый.gnaural")
      expect(renamed.path).toBe(join(fixture.outsideDir, "Чужой новый.gnaural"))
    }
  })

  test.if(process.platform === "win32")("«нет диска» БЕЗ забора: копия на отсутствующую букву — 409 с кодом ОС, форма назовёт «нет доступа»", async () => {
    // Эту ветку до QF3 запирала фаза 5(б) np34. В песочнице её теперь закрывает забор (буква вне
    // `files/`) — подпись та же, но серверная ветка «mkdir на нет-диск → EPERM → 409» больше не
    // проходится, поэтому она заперта здесь, без забора. ЗАМЕРЕНО (NP7.3, повторено критиком QF3):
    // Bun на `mkdir('Q:\np73', { recursive: true })` отвечает «EPERM … mkdir '\'», а не ENOENT.
    const letter = [..."QRSTUVWXYZ"].find((aLetter) => !existsSync(`${aLetter}:\\`))
    if (letter === undefined) {
      console.warn("· свободной буквы диска Q..Z нет — ветка «нет диска» здесь не измерена")
      return
    }
    const fixture = await makeFencedFixture(null)
    const source = await seedSourceProject(fixture, "Источник.gnaural")

    const refusal = await caughtStoreError(fixture.store.copyProject(source.info.id, `${letter}:\\np73\\Диск NP73.gnaural`))
    expect(refusal.status).toBe(409)
    // Код ОС в тексте — единственное, по чему клиент отличит «туда писать нельзя» от «файл занят».
    expect(refusal.message).toMatch(/\((EPERM|EACCES)\)/)
    expect(describeProjectNameFailure(describeProjectApiFailure(new ProjectApiError(refusal.message, refusal.status)), "copy").reasonKey)
      .toBe("audio.projectNameReasonAccess")
    expect(existsSync(`${letter}:\\`)).toBe(false)
  })

  test("отказ забора форма назовёт «нет доступа на запись», а не «непредвиденным сбоем» (разбор клиента NP7.3)", async () => {
    // Клиент различает причину отказа ручки по коду в ТЕКСТЕ (project-name-rules.ts, fileSystemReason):
    // 403 у него — «прочее». Код EACCES в отказе забора стоит ради этого, и замок держит связь
    // настоящим отказом стора и настоящим разбором клиента, а не переписанной копией правила.
    const fixture = await makeFencedFixture("files")
    const source = await seedSourceProject(fixture, "Источник.gnaural")
    const outside = await openOutsideDocument(fixture, "Чужой.gnaural")

    const copyRefusal = await caughtStoreError(fixture.store.copyProject(source.info.id, join(fixture.outsideDir, "Наружу.gnaural")))
    const renameRefusal = await caughtStoreError(fixture.store.renameProject(outside.info.id, "Чужой новый.gnaural"))
    const reasonOf = (aRefusal: { readonly status: number; readonly message: string }, aOperation: "copy" | "rename"): string =>
      describeProjectNameFailure(describeProjectApiFailure(new ProjectApiError(aRefusal.message, aRefusal.status)), aOperation).reasonKey

    expect({ copy: copyRefusal.status, rename: renameRefusal.status }).toEqual({ copy: 403, rename: 403 })
    expect({ copy: reasonOf(copyRefusal, "copy"), rename: reasonOf(renameRefusal, "rename") })
      .toEqual({ copy: "audio.projectNameReasonAccess", rename: "audio.projectNameReasonAccess" })
  })
})

// QF8 (F-0073): запись секции при ЗАНЯТОМ project.scp.json. На Windows `rename` временного файла
// поверх цели отказывает EPERM, пока цель открыта кем угодно, хоть на чтение, — а читают её все: сам
// сервер вне очереди проекта (getProject каждой дописки журнала, getSection и openProject рендера),
// пробы, антивирус. До QF8 такая запись отвечала 500 с первой же попытки (3 из 22 прогонов np34).
// Держатель здесь — настоящий хэндл на чтение (тот же жест, что у читателя в продакшене), а не
// подменённый `rename`. Только Windows: на POSIX `rename` поверх открытого файла проходит всегда, и
// замок там прошёл бы сам собой.
describe("QF8 (F-0073): запись project.scp.json, пока его держат на чтение", () => {
  const openStore = async (): Promise<{ store: ReturnType<typeof createProjectStore>; id: string; scp: string; dir: string }> => {
    const root = await makeFixtureDir()
    const sourceDir = await makeFixtureDir()
    const source = join(sourceDir, "Занят.gnaural")
    await writeFile(source, "<gnaural/>")
    const store = createProjectStore({ resolveUserDataRoot: () => root })
    const info = await store.openProject(source)
    await store.putSection(info.id, "before", { kept: true })
    return { store, id: info.id, dir: info.dir, scp: join(info.dir, PROJECT_FILE_NAME) }
  }

  /** Предпосылка замка, проверяемая на месте, а не по памяти: открытый на чтение хэндл действительно
   *  роняет голый `rename` поверх цели. Без неё зелёное ниже ничего бы не значило. */
  const expectHolderBlocksRename = async (aDir: string, aTarget: string): Promise<void> => {
    const probe = join(aDir, `.qf8-probe-${randomUUID()}`)
    await writeFile(probe, "{}")
    const { rename } = await import("node:fs/promises")
    let code = "renamed"
    try {
      await rename(probe, aTarget)
    } catch (error) {
      code = (error as { code?: string }).code ?? "?"
    }
    await rm(probe, { force: true })
    expect(code).toBe("EPERM")
  }

  const sectionsOnDisk = async (aScp: string): Promise<Record<string, unknown>> =>
    (JSON.parse(await readFile(aScp, "utf8")) as { sections: Record<string, unknown> }).sections

  const tempLeftovers = async (aDir: string): Promise<string[]> =>
    (await readdir(aDir)).filter((aName) => aName.startsWith(`.${PROJECT_FILE_NAME}.tmp-`))

  test.if(process.platform === "win32")("держатель отпустил файл через 60 мс — запись секции ПОВТОРЯЕТСЯ и проходит", async () => {
    const { store, id, scp, dir } = await openStore()
    const holder = openSync(scp, "r")
    let released = false
    try {
      await expectHolderBlocksRename(dir, scp)
      const releaseTimer = setTimeout(() => {
        closeSync(holder)
        released = true
      }, 60)
      const startedAt = Date.now()
      const written = await store.putSection(id, "gtrackLanes", { journalAt: "c42", lanes: ["mode:base"] })
      clearTimeout(releaseTimer)
      // Прошла ПОСЛЕ освобождения, а не в обход держателя: иначе замок проверял бы не повтор.
      expect({ releasedBeforeAnswer: released, waitedMs: Date.now() - startedAt >= 50 }).toEqual({ releasedBeforeAnswer: true, waitedMs: true })
      expect(written.sections).toEqual(["before", "gtrackLanes"])
      expect(await sectionsOnDisk(scp)).toEqual({ before: { kept: true }, gtrackLanes: { journalAt: "c42", lanes: ["mode:base"] } })
      expect(await tempLeftovers(dir)).toEqual([])
    } finally {
      if (!released) closeSync(holder)
    }
  })

  test.if(process.platform === "win32")("держатель не отпускает — отказ с кодом через ограниченный срок, файл прежний, временного нет", async () => {
    const { store, id, scp, dir } = await openStore()
    const holder = openSync(scp, "r")
    try {
      await expectHolderBlocksRename(dir, scp)
      const startedAt = Date.now()
      let caught: unknown = null
      try {
        await store.putSection(id, "gtrackLanes", { lanes: ["lost?"] })
      } catch (error) {
        caught = error
      }
      const elapsedMs = Date.now() - startedAt
      // Код ОС — в тексте: по нему клиент узнаёт «занят» и повторяет сам (write-retry.ts, QF-D1).
      expect(caught instanceof Error ? caught.message : String(caught)).toMatch(/\bEPERM\b/)
      // Повтор был (сумма пауз 635 мс), но бюджет ограничен: держатель дольше — забота клиента.
      expect({ retried: elapsedMs >= 600, bounded: elapsedMs < 5_000 }).toEqual({ retried: true, bounded: true })
      expect(await tempLeftovers(dir)).toEqual([])
    } finally {
      closeSync(holder)
    }
    expect(await sectionsOnDisk(scp)).toEqual({ before: { kept: true } })
    // Очередь проекта не заклинило отказом: следующая запись проходит.
    await store.putSection(id, "gtrackLanes", { lanes: ["after"] })
    expect(await sectionsOnDisk(scp)).toEqual({ before: { kept: true }, gtrackLanes: { lanes: ["after"] } })
  })

  test("отказ, который не про занятость, не повторяется: пропавшая папка — сразу ENOENT", async () => {
    const { renameOverBusyTarget } = await import("./project-store")
    const dir = await makeFixtureDir()
    const startedAt = Date.now()
    let code = ""
    try {
      await renameOverBusyTarget(join(dir, "нет-такого.tmp"), join(dir, "нет-папки", PROJECT_FILE_NAME), [1_000, 1_000])
    } catch (error) {
      code = (error as { code?: string }).code ?? "?"
    }
    expect({ code, immediate: Date.now() - startedAt < 500 }).toEqual({ code: "ENOENT", immediate: true })
  })
})

// QF8 (F-0082): существующий project.scp.json, который НЕ ЧИТАЕТСЯ, — не «проекта нет». Держатель
// здесь настоящий и исключительный: PowerShell открывает файл с FileShare.None (так держат файл
// программы, которым чужое чтение мешает), и Node тогда не может даже прочесть его — EBUSY. До правки
// такое чтение было null: getProject → null (404 у ручек), putSection → 404, а openProject заводил
// проект ЗАНОВО с пустыми секциями поверх настоящих — и с повтором rename (QF8) дожидался ухода
// держателя и действительно стирал их (замер критика QF8: 2 из 2). Только Windows: FileShare — её.
/** Держатель встал — вернуть ОБЪЕКТ с промисом ухода: сам промис из async-функции был бы усыновлён,
 *  и `await` ждал бы уже ухода держателя, а не его прихода. Общий для QF8 (F-0082) и QF13 (F-0087). */
const holdExclusively = async (aPath: string, aMs: number): Promise<{ readonly released: Promise<void> }> => {
  const { spawn } = await import("node:child_process")
  const script = `$f=[System.IO.File]::Open('${aPath}','Open','Read','None'); [Console]::Out.WriteLine('HELD'); [Console]::Out.Flush(); Start-Sleep -Milliseconds ${aMs}; $f.Close()`
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: ["ignore", "pipe", "pipe"] })
  const exited = new Promise<void>((aResolve) => child.on("exit", () => aResolve()))
  await new Promise<void>((aResolve, aReject) => {
    child.stdout.on("data", (aChunk: Buffer) => { if (aChunk.toString().includes("HELD")) aResolve() })
    child.on("exit", () => aReject(new Error("holder exited before HELD")))
  })
  return { released: exited }
}

describe("QF8 (F-0082): project.scp.json есть, но не читается — не «проекта нет»", () => {
  const seeded = async (): Promise<{ store: ReturnType<typeof createProjectStore>; source: string; id: string; scp: string; root: string }> => {
    const root = await makeFixtureDir()
    const sourceDir = await makeFixtureDir()
    const source = join(sourceDir, "Held.gnaural")
    await writeFile(source, "<gnaural/>")
    const store = createProjectStore({ resolveUserDataRoot: () => root })
    const info = await store.openProject(source)
    await store.putSection(info.id, "voiceState", { "0": { muted: true } })
    await store.putSection(info.id, "gtrackLanes", { lanes: ["keep-me"] })
    return { store, source, id: info.id, scp: join(info.dir, PROJECT_FILE_NAME), root }
  }

  const KEPT = { voiceState: { "0": { muted: true } }, gtrackLanes: { lanes: ["keep-me"] } }
  const sectionsOnDisk = async (aScp: string): Promise<Record<string, unknown>> =>
    (JSON.parse(await readFile(aScp, "utf8")) as { sections: Record<string, unknown> }).sections

  /** Предпосылка на месте: держатель действительно не даёт Node даже прочесть файл. */
  const expectReadBlocked = async (aScp: string): Promise<void> => {
    let code = "read"
    try {
      await readFile(aScp, "utf8")
    } catch (error) {
      code = (error as { code?: string }).code ?? "?"
    }
    expect(code).toBe("EBUSY")
  }

  test.if(process.platform === "win32")("держатель отпустил файл внутри окна повтора — openProject и putSection секций не стирают", async () => {
    const { store, source, id, scp } = await seeded()
    const { released } = await holdExclusively(scp, 250)
    await expectReadBlocked(scp)
    const reopened = await store.openProject(source)
    await released
    expect([...reopened.sections].sort()).toEqual(["gtrackLanes", "voiceState"])
    expect(await sectionsOnDisk(scp)).toEqual(KEPT)

    const { released: releasedAgain } = await holdExclusively(scp, 250)
    await expectReadBlocked(scp)
    await store.putSection(id, "waveform", { zoom: 2 })
    await releasedAgain
    expect(await sectionsOnDisk(scp)).toEqual({ ...KEPT, waveform: { zoom: 2 } })
  })

  test.if(process.platform === "win32")("держатель дольше окна — 503 «занят» с кодом, не 404 и не пустой проект; список его пропускает", async () => {
    const { store, source, id, scp, root } = await seeded()
    // Второй, читаемый проект: список обязан остаться списком, а не отказом.
    const otherSource = join(dirname(source), "Free.gnaural")
    await writeFile(otherSource, "<gnaural/>")
    const other = await store.openProject(otherSource)
    const { released } = await holdExclusively(scp, 6_000) // пять обращений по ~0,65 с повтора каждое
    await expectReadBlocked(scp)
    const statusOf = async (aRun: () => Promise<unknown>): Promise<string> => {
      try {
        const value = await aRun()
        return value === null ? "null" : "ok"
      } catch (error) {
        return isProjectStoreError(error) ? `${error.status}${/\bEBUSY\b/.test(error.message) ? " EBUSY" : ""}` : `throw ${String(error)}`
      }
    }
    const outcome = {
      getProject: await statusOf(() => store.getProject(id)),
      getSection: await statusOf(() => store.getSection(id, "voiceState")),
      putSection: await statusOf(() => store.putSection(id, "waveform", { zoom: 3 })),
      openProject: await statusOf(() => store.openProject(source)),
      list: (await store.listProjects()).map((aInfo) => aInfo.id),
    }
    await released
    expect(outcome).toEqual({ getProject: "503 EBUSY", getSection: "503 EBUSY", putSection: "503 EBUSY", openProject: "503 EBUSY", list: [other.id] })
    expect(await sectionsOnDisk(scp)).toEqual(KEPT)
    expect((await readdir(join(root, PROJECTS_DIR_NAME))).sort()).toEqual([id, other.id].sort())
  }, 20_000)
})

// QF8 (F-0083): deleteProject отвечал 404 «Project not found», когда папка проекта на месте, а её
// project.scp.json не читается (повреждён, занят, стёрт прошлым частичным rm). Клиент (QF11,
// isProjectAlreadyGone) принимал это за удаление: журнал открытого файла забыт, строка пропала, а папка
// с журналом осталась на диске — невидимая. Теперь 404 — только когда папки нет.
describe("QF8 (F-0083): удаление проекта судит папка, а не project.scp.json", () => {
  const seededProject = async (): Promise<{ store: ReturnType<typeof createProjectStore>; id: string; dir: string; root: string }> => {
    const root = await makeFixtureDir()
    const sourceDir = await makeFixtureDir()
    const source = join(sourceDir, "Doomed.gnaural")
    await writeFile(source, "<gnaural/>")
    const store = createProjectStore({ resolveUserDataRoot: () => root })
    const info = await store.openProject(source)
    await mkdir(join(info.dir, UNDO_LOG_DIR_NAME), { recursive: true })
    await writeFile(join(info.dir, UNDO_LOG_DIR_NAME, "seg-000001.jsonl"), "{}\n")
    return { store, id: info.id, dir: info.dir, root }
  }

  test("повреждённый project.scp.json — папка удаляется целиком (не 404)", async () => {
    const { store, id, dir, root } = await seededProject()
    await writeFile(join(dir, PROJECT_FILE_NAME), "{ это не json")
    await store.deleteProject(id)
    expect(existsSync(dir)).toBe(false)
    expect(await readdir(join(root, PROJECTS_DIR_NAME))).toEqual([])
  })

  test("project.scp.json стёрт, журнал остался — папка удаляется целиком (не 404)", async () => {
    const { store, id, dir, root } = await seededProject()
    await rm(join(dir, PROJECT_FILE_NAME))
    await store.deleteProject(id)
    expect(existsSync(dir)).toBe(false)
    expect(await readdir(join(root, PROJECTS_DIR_NAME))).toEqual([])
  })

  test("папки нет — 404 (по нему клиент и понимает «уже удалён»)", async () => {
    const { store, id, dir } = await seededProject()
    await rm(dir, { recursive: true, force: true })
    await expectStoreError(store.deleteProject(id), 404)
  })

  test.if(process.platform === "win32")("держатель внутри папки — честный отказ «занят», и на диске НЕ изменилось ничего", async () => {
    const { store, id, dir, root } = await seededProject()
    const held = join(dir, TEMP_DIR_NAME, "render-copy.gnaural")
    await mkdir(dirname(held), { recursive: true })
    await writeFile(held, "<gnaural/>")
    const before = (await readdir(dir)).sort()
    const holder = openSync(held, "r")
    let status = 0
    try {
      await store.deleteProject(id)
    } catch (error) {
      status = isProjectStoreError(error) ? error.status : -1
    } finally {
      closeSync(holder)
    }
    expect(status).toBe(409)
    expect((await readdir(dir)).sort()).toEqual(before)
    expect(existsSync(join(dir, PROJECT_FILE_NAME))).toBe(true)
    // Отложенной папки после отказа не остаётся — «Очистить» и копия считают записи projects/ поштучно.
    expect((await readdir(join(root, PROJECTS_DIR_NAME))).sort()).toEqual([id])
  })
})

// QF8 (замечание 9 критика): project.scp.json «только для чтения» не пройдёт никогда — не «занят».
describe("QF8: project.scp.json только для чтения — 403 сразу, без повторов «занят»", () => {
  test.if(process.platform === "win32")("putSection → 403 с фразой read-only быстрее окна повтора; файл прежний", async () => {
    const root = await makeFixtureDir()
    const sourceDir = await makeFixtureDir()
    const source = join(sourceDir, "Locked.gnaural")
    await writeFile(source, "<gnaural/>")
    const store = createProjectStore({ resolveUserDataRoot: () => root })
    const info = await store.openProject(source)
    await store.putSection(info.id, "voiceState", { kept: true })
    const scp = join(info.dir, PROJECT_FILE_NAME)
    const { chmod } = await import("node:fs/promises")
    await chmod(scp, 0o444)
    let refusal: { status: number; message: string } | null = null
    const startedAt = Date.now()
    try {
      await store.putSection(info.id, "waveform", { zoom: 2 })
    } catch (error) {
      refusal = isProjectStoreError(error) ? { status: error.status, message: error.message } : { status: -1, message: String(error) }
    } finally {
      await chmod(scp, 0o666)
    }
    expect({ status: refusal?.status, readOnly: /read-only/.test(refusal?.message ?? ""), fast: Date.now() - startedAt < 400 })
      .toEqual({ status: 403, readOnly: true, fast: true })
    expect((JSON.parse(await readFile(scp, "utf8")) as { sections: unknown }).sections).toEqual({ voiceState: { kept: true } })
  })
})

// QF13 (F-0087): запасной обход locateProject ПРОПУСКАЛ нечитаемый кандидат и, никого не найдя, отвечал
// «проекта нет» — openProject заводил новый проект под хэшем нового пути. Если пропущенный был
// ПЕРЕПРИВЯЗАННЫМ проектом этого документа (держатель без общего чтения дольше 635 мс повтора чтения), —
// дубликат навсегда: следующие открытия находят его первичным поиском. Держатель настоящий (PowerShell,
// FileShare.None), стор настоящий. Только Windows: FileShare — её.
describe("QF13 (F-0087): занятый перепривязанный проект — 503 «занят», а не дубликат", () => {
  const relinked = async (): Promise<{ store: ReturnType<typeof createProjectStore>; root: string; docs: string; newPath: string; id: string; scp: string }> => {
    const root = await makeFixtureDir()
    const docs = await makeFixtureDir()
    const oldPath = join(docs, "Old.gnaural")
    const newPath = join(docs, "New.gnaural")
    await writeFile(oldPath, "<gnaural/>")
    await writeFile(newPath, "<gnaural/>")
    const store = createProjectStore({ resolveUserDataRoot: () => root })
    const info = await store.openProject(oldPath)
    await store.putSection(info.id, "voiceState", { "0": { muted: true } })
    // Папка названа по СТАРОМУ пути, а source.path — новый: первичный поиск нового пути её не найдёт.
    await store.relinkProject(info.id, newPath)
    return { store, root, docs, newPath, id: info.id, scp: join(info.dir, PROJECT_FILE_NAME) }
  }

  const outcomeOf = async (aRun: () => Promise<ProjectInfo>, aRelinkedId: string): Promise<{ readonly text: string; readonly message: string }> => {
    try {
      const opened = await aRun()
      return { text: opened.id === aRelinkedId ? "opened relinked" : `opened NEW ${opened.id}`, message: "" }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { text: isProjectStoreError(error) ? `${error.status}${/\bEBUSY\b/.test(message) ? " EBUSY" : ""}` : `throw ${message}`, message }
    }
  }

  test.if(process.platform === "win32")("держатель в момент открытия нового пути — 503 EBUSY, папка одна; после ухода открывается ТОТ ЖЕ проект", async () => {
    const { store, root, newPath, id, scp } = await relinked()
    const { released } = await holdExclusively(scp, 2_500)
    let blocked = "read"
    try {
      await readFile(scp, "utf8")
    } catch (error) {
      blocked = (error as { code?: string }).code ?? "?"
    }
    const during = await outcomeOf(() => store.openProject(newPath), id)
    await released
    const folders = (await readdir(join(root, PROJECTS_DIR_NAME))).sort()
    const after = await outcomeOf(() => store.openProject(newPath), id)
    // Предпосылка: держатель ДЕЙСТВИТЕЛЬНО не давал прочесть файл — иначе зелёное значило бы ничего.
    expect(blocked).toBe("EBUSY")
    expect({ during: during.text, folders, after: after.text }).toEqual({ during: "503 EBUSY", folders: [id], after: "opened relinked" })
    // Клиент повторяет открытие по «занят» (QF13, F-0085): этот ответ он обязан узнать именно как занятость.
    expect(describeWriteFailure(new ProjectApiError(during.message, 503)).kind).toBe("busy")
  }, 20_000)

  // Отказ ДОСТУПА — не держатель: он не пройдёт сам. Отвечать на него 503 значило бы, что одна испорченная
  // чужая папка навсегда запрещает открывать новые файлы. Такой кандидат пропускается, как прежде.
  test("кандидат с запретом чтения (ACL, вне Windows — chmod) — пропускается: новый файл открывается", async () => {
    const { store, root, docs, id, scp } = await relinked()
    const freshPath = join(docs, "Fresh.gnaural")
    await writeFile(freshPath, "<gnaural/>")
    const EVERYONE = "*S-1-1-0"
    const deny = onWindows ? Bun.spawnSync(["icacls", scp, "/deny", `${EVERYONE}:(R)`]) : Bun.spawnSync(["chmod", "000", scp])
    let code = "read"
    let fresh = { text: "", message: "" }
    try {
      expect(deny.exitCode).toBe(0)
      try {
        await readFile(scp, "utf8")
      } catch (error) {
        code = (error as { code?: string }).code ?? "?"
      }
      fresh = await outcomeOf(() => store.openProject(freshPath), id)
    } finally {
      Bun.spawnSync(onWindows ? ["icacls", scp, "/remove:d", EVERYONE] : ["chmod", "644", scp])
    }
    expect(code).toBe(onWindows ? "EPERM" : "EACCES")
    expect(fresh.text.startsWith("opened NEW ")).toBe(true)
    expect((await readdir(join(root, PROJECTS_DIR_NAME))).length).toBe(2)
  }, 20_000)
})

// QF13 (F-0084): «Переименовать» больше не блокируется серией записи секций, которая сама не кончится
// (403 «только для чтения»), — значит, сервер обязан честно отказать ДО изменений: переименование
// переписывает project.scp.json (новый source.path), а он только для чтения. До правки ответ был тем же
// 403, но в САМОМ КОНЦЕ: документ и папка уже переехали, project.scp.json со старым путём, и открыть
// переименованное было нельзя (замер qf13/probe-readonly-rename.ts на настоящем сторе).
describe("QF13 (F-0084): переименование при project.scp.json «только для чтения» — отказ до изменений", () => {
  test.if(process.platform === "win32")("403 read-only; документ и папка на месте; проект по-прежнему открывается", async () => {
    const { chmod } = await import("node:fs/promises")
    const root = await makeFixtureDir()
    const docs = await makeFixtureDir()
    const source = join(docs, "Locked.gnaural")
    await writeFile(source, "<gnaural/>")
    const store = createProjectStore({ resolveUserDataRoot: () => root })
    const info = await store.openProject(source)
    await store.putSection(info.id, "voiceState", { kept: true })
    const projectsRoot = join(root, PROJECTS_DIR_NAME)
    await chmod(join(info.dir, PROJECT_FILE_NAME), 0o444)
    let refusal: { status: number; message: string } | null = null
    try {
      await store.renameProject(info.id, "Renamed.gnaural")
    } catch (error) {
      refusal = isProjectStoreError(error) ? { status: error.status, message: error.message } : { status: -1, message: String(error) }
    } finally {
      // До правки папка успевала переехать — снять атрибут там, где файл проекта оказался.
      for (const dir of await readdir(projectsRoot)) {
        await chmod(join(projectsRoot, dir, PROJECT_FILE_NAME), 0o666).catch(() => undefined)
      }
    }
    expect({ status: refusal?.status, readOnly: /read-only/.test(refusal?.message ?? "") }).toEqual({ status: 403, readOnly: true })
    expect({ docs: (await readdir(docs)).sort(), projects: await readdir(projectsRoot) }).toEqual({ docs: ["Locked.gnaural"], projects: [info.id] })
    const reopened = await store.openProject(source)
    expect({ id: reopened.id, sections: [...reopened.sections] }).toEqual({ id: info.id, sections: ["voiceState"] })
  })

  // Замечание 1 критика QF13: тот же 403 у записи секций рождает запрет записи в ПАПКУ проекта (ACL), а
  // бит записи файла его не видит. Проба критика qf13c/probe-acl-rename.ts: документ и папка переехали,
  // ответ 403, новый путь не открывается. Запрет — `(WD)` на папке проекта: создать в ней файл нельзя.
  test("запрет записи в папку проекта (ACL, вне Windows — chmod) — 403 до изменений; документ и папка на месте", async () => {
    const root = await makeFixtureDir()
    const docs = await makeFixtureDir()
    const source = join(docs, "Fenced.gnaural")
    await writeFile(source, "<gnaural/>")
    const store = createProjectStore({ resolveUserDataRoot: () => root })
    const info = await store.openProject(source)
    await store.putSection(info.id, "voiceState", { kept: true })
    const projectsRoot = join(root, PROJECTS_DIR_NAME)
    const EVERYONE = "*S-1-1-0"
    const deny = onWindows ? Bun.spawnSync(["icacls", info.dir, "/deny", `${EVERYONE}:(WD)`]) : Bun.spawnSync(["chmod", "555", info.dir])
    let sectionRefusal = 0
    let refusal: { status: number; message: string } | null = null
    try {
      expect(deny.exitCode).toBe(0)
      // Предпосылка: запись секций правда отказывает 403 — это та серия, что F-0084 больше не блокирует.
      await store.putSection(info.id, "waveform", { zoom: 2 }).catch((aError: unknown) => {
        sectionRefusal = isProjectStoreError(aError) ? aError.status : -1
      })
      try {
        await store.renameProject(info.id, "Renamed.gnaural")
      } catch (error) {
        refusal = isProjectStoreError(error) ? { status: error.status, message: error.message } : { status: -1, message: String(error) }
      }
    } finally {
      for (const dir of await readdir(projectsRoot)) {
        Bun.spawnSync(onWindows ? ["icacls", join(projectsRoot, dir), "/remove:d", EVERYONE] : ["chmod", "755", join(projectsRoot, dir)])
      }
    }
    expect(sectionRefusal).toBe(403)
    expect({ status: refusal?.status, noWrite: /No write permission/.test(refusal?.message ?? "") }).toEqual({ status: 403, noWrite: true })
    expect({ docs: (await readdir(docs)).sort(), projects: await readdir(projectsRoot) }).toEqual({ docs: ["Fenced.gnaural"], projects: [info.id] })
    expect((await store.openProject(source)).id).toBe(info.id)
  })

  // Откат: запись project.scp.json сорвалась уже ПОСЛЕ переезда (проверки до изменений её не предсказали).
  // Срыв ставит настоящий хук переименования — он зовётся внутри очереди, после проверок и до rename:
  // атрибут «только чтение» появляется ровно в этом окне.
  test.if(process.platform === "win32")("запись сорвалась после переезда — оба rename откатаны, проект открывается по старому пути", async () => {
    const { chmod } = await import("node:fs/promises")
    const root = await makeFixtureDir()
    const docs = await makeFixtureDir()
    const source = join(docs, "Rolled.gnaural")
    await writeFile(source, "<gnaural/>")
    const store = createProjectStore({ resolveUserDataRoot: () => root })
    const info = await store.openProject(source)
    await store.putSection(info.id, "voiceState", { kept: true })
    const projectsRoot = join(root, PROJECTS_DIR_NAME)
    let refusal: { status: number; message: string } | null = null
    try {
      await store.renameProject(info.id, "Rolled-new.gnaural", {
        beforeRename: async () => {
          await chmod(join(info.dir, PROJECT_FILE_NAME), 0o444)
        },
      })
    } catch (error) {
      refusal = isProjectStoreError(error) ? { status: error.status, message: error.message } : { status: -1, message: String(error) }
    } finally {
      for (const dir of await readdir(projectsRoot)) {
        await chmod(join(projectsRoot, dir, PROJECT_FILE_NAME), 0o666).catch(() => undefined)
      }
    }
    expect(refusal?.status).toBe(403)
    expect({ docs: (await readdir(docs)).sort(), projects: await readdir(projectsRoot) }).toEqual({ docs: ["Rolled.gnaural"], projects: [info.id] })
    const reopened = await store.openProject(source)
    expect({ id: reopened.id, sections: [...reopened.sections] }).toEqual({ id: info.id, sections: ["voiceState"] })
  })
})

// QF13 (замечание 2 критика QF13): запрет ЧТЕНИЯ project.scp.json (ACL) — не «занят». Прежде он уходил
// 503 «held by another process (EPERM)», клиент повторял открытие вечно с ложной плашкой «занят» (проба
// критика C1: 31 открытие за 133 с). Теперь 403 «нет доступа»: клиент говорит один раз и не повторяет.
describe("QF13: запрет чтения project.scp.json (ACL) — 403 «нет доступа», а не 503 «занят»", () => {
  test("openProject и getProject — 403 с кодом; клиент не узнаёт в нём занятость", async () => {
    const root = await makeFixtureDir()
    const docs = await makeFixtureDir()
    const source = join(docs, "Denied.gnaural")
    await writeFile(source, "<gnaural/>")
    const store = createProjectStore({ resolveUserDataRoot: () => root })
    const info = await store.openProject(source)
    const scp = join(info.dir, PROJECT_FILE_NAME)
    const EVERYONE = "*S-1-1-0"
    const deny = onWindows ? Bun.spawnSync(["icacls", scp, "/deny", `${EVERYONE}:(R)`]) : Bun.spawnSync(["chmod", "000", scp])
    const statusOf = async (aRun: () => Promise<unknown>): Promise<{ status: number; message: string }> => {
      try {
        await aRun()
        return { status: 200, message: "" }
      } catch (error) {
        return isProjectStoreError(error) ? { status: error.status, message: error.message } : { status: -1, message: String(error) }
      }
    }
    let open = { status: 0, message: "" }
    let get = { status: 0, message: "" }
    try {
      expect(deny.exitCode).toBe(0)
      open = await statusOf(() => store.openProject(source))
      get = await statusOf(() => store.getProject(info.id))
    } finally {
      Bun.spawnSync(onWindows ? ["icacls", scp, "/remove:d", EVERYONE] : ["chmod", "644", scp])
    }
    expect({ open: open.status, get: get.status, code: /\((EPERM|EACCES)\)/.test(open.message), held: /held by another process/.test(open.message) })
      .toEqual({ open: 403, get: 403, code: true, held: false })
    expect(describeWriteFailure(new ProjectApiError(open.message, 403)).kind).toBe("failed")
    expect((await store.openProject(source)).id).toBe(info.id)
  }, 20_000)
})

describe("список проектов под задержкой диска — без последовательного обхода (light-routes-load LRL2.1, LRL-D3, LRL-D6, F-0148)", () => {
  // Форма корня владельца (замер 2026-12-17, %LOCALAPPDATA%\KKSoundCore\projects): 29 проектов; у каждого
  // project.scp.json и tmp/, у 27 — schedule-shadow.json, у 8 — undo-log/ (16 файлов), ещё 12 файлов в tmp/ —
  // 66 папок, 84 файла.
  const PROJECTS = 29
  const L = 20
  // Обращения одного обхода: readdir корня 1 + на проект project.json, exists исходника, readdir папки (29 × 3) +
  // readdir подпапок 37 (tmp 29 + undo-log 8) + stat каждого файла 84 = 209. Прежний код — 254 подряд (undo-log
  // обходился второй раз, а readdir undo-log пробовался у всех 29).
  const CALLS = 1 + PROJECTS * 3 + (PROJECTS + 8) + 84
  // Глубина обхода: readdir корня → project.json → readdir папки проекта → readdir подпапки → stat файла.
  const DEPTH = 5
  // Граница — из правила LRL-D3 «параллельно с ограничением PROJECT_DISK_CONCURRENCY»: ⌈обращений / ограничение⌉
  // волн плюс глубина плюс 2 (запас LRL-D6). Прежний код — не меньше 254 × L. Волна длится столько, сколько на деле
  // длилось обращение: таймер на 20 мс под нагрузкой соседних файлов даёт и 23.
  const WAVES = Math.ceil(CALLS / PROJECT_DISK_CONCURRENCY) + DEPTH + 2

  test("29 проектов формы корня владельца при задержке L на каждое обращение — ≤ (⌈209/8⌉ + глубина + 2) × L, один обход, не больше 8 одновременно, размеры прежние", async () => {
    const root = await makeFixtureDir()
    const sourceDir = await makeFixtureDir()
    const projectsRoot = join(root, PROJECTS_DIR_NAME)
    const expected = new Map<string, { projectBytes: number; undoJournalBytes: number | null }>()
    for (let i = 0; i < PROJECTS; i += 1) {
      const source = join(sourceDir, `p${i}.gnaural`)
      await writeFile(source, "<gnaural/>")
      const id = projectDirName(source)
      const dir = join(projectsRoot, id)
      await mkdir(join(dir, TEMP_DIR_NAME), { recursive: true })
      const data = createProjectFileData({ path: normalizeSourcePath(source), sizeBytes: 10, modifiedAtMs: 0 })
      await writeProjectFile(dir, { ...data, updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() })
      if (i < 27) await writeFile(join(dir, SHADOW_FILE_NAME), "s".repeat(100 + i))
      if (i < 12) await writeFile(join(dir, TEMP_DIR_NAME, "work.gnaural"), "t".repeat(1000 + i))
      let undo: number | null = null
      if (i < 8) {
        await mkdir(join(dir, UNDO_LOG_DIR_NAME))
        await writeFile(join(dir, UNDO_LOG_DIR_NAME, "seg-00000001.jsonl"), "u".repeat(500 + i))
        await writeFile(join(dir, UNDO_LOG_DIR_NAME, "refs.json"), "r".repeat(50))
        undo = 550 + i
      }
      let total = 0
      const sizeOf = async (aDir: string): Promise<void> => {
        for (const entry of await readdir(aDir, { withFileTypes: true })) {
          if (entry.isDirectory()) await sizeOf(join(aDir, entry.name))
          else total += (await stat(join(aDir, entry.name))).size
        }
      }
      await sizeOf(dir)
      expected.set(id, { projectBytes: total, undoJournalBytes: undo })
    }
    // Предусловие — форма та, что заявлена (66 папок, 84 файла).
    let dirs = 0
    let files = 0
    const countTree = async (aDir: string): Promise<void> => {
      for (const entry of await readdir(aDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          dirs += 1
          await countTree(join(aDir, entry.name))
        } else {
          files += 1
        }
      }
    }
    await countTree(projectsRoot)
    expect({ dirs, files }).toEqual({ dirs: 66, files: 84 })

    // Обращения к диску — настоящие, но каждое ждёт L до вызова; счёт и пик одновременных.
    const counts = { calls: 0, readdir: 0, inFlight: 0, maxInFlight: 0, totalMs: 0 }
    const delayed = <A, R>(aKind: string, aFn: (aArg: A) => Promise<R>) => async (aArg: A): Promise<R> => {
      counts.calls += 1
      if (aKind === "readdir") counts.readdir += 1
      counts.inFlight += 1
      counts.maxInFlight = Math.max(counts.maxInFlight, counts.inFlight)
      const calledAt = performance.now()
      try {
        await Bun.sleep(L)
        return await aFn(aArg)
      } finally {
        counts.inFlight -= 1
        counts.totalMs += performance.now() - calledAt
      }
    }
    const diskAccess: ProjectStoreDiskAccess = {
      readFile: delayed("readFile", (aPath: string) => readFile(aPath, "utf8")),
      readdir: delayed("readdir", (aPath: string) => readdir(aPath, { withFileTypes: true })),
      stat: delayed("stat", (aPath: string) => stat(aPath)),
      exists: delayed("exists", (aPath: string) => Bun.file(aPath).exists()),
    }
    const store = createProjectStore({ resolveUserDataRoot: () => root, diskAccess })

    const started = performance.now()
    const listed = await store.listProjects()
    const elapsedMs = performance.now() - started
    const boundMs = WAVES * Math.max(L, counts.totalMs / counts.calls)
    console.log(`[LRL2.1] список ${PROJECTS} проектов при L=${L} мс: ${Math.round(elapsedMs)} мс (граница ${Math.round(boundMs)} мс = ${WAVES} волн), обращений ${counts.calls}, одновременно ≤ ${counts.maxInFlight}`)

    expect({ projects: listed.length, calls: counts.calls, readdir: counts.readdir }).toEqual({ projects: PROJECTS, calls: CALLS, readdir: 1 + PROJECTS + PROJECTS + 8 })
    expect(counts.maxInFlight).toBeLessThanOrEqual(PROJECT_DISK_CONCURRENCY)
    expect(counts.maxInFlight).toBe(PROJECT_DISK_CONCURRENCY)
    expect(elapsedMs).toBeLessThanOrEqual(boundMs)
    // Ответ — тот же, что дал бы прежний код: порядок по updatedAt (убывание), размеры проекта и журнала.
    expect(listed.map((aInfo) => aInfo.updatedAt)).toEqual([...listed.map((aInfo) => aInfo.updatedAt)].sort().reverse())
    for (const info of listed) {
      expect({ id: info.id, projectBytes: info.projectBytes, undoJournalBytes: info.undoJournalBytes, sourceStatus: info.sourceStatus })
        .toEqual({ id: info.id, ...expected.get(info.id)!, sourceStatus: "ok" })
    }
  }, 30_000)
})
