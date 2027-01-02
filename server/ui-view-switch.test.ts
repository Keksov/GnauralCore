// ui-profiles UIP2.2 — замки серверной операции «убрать свой вид» и возврата, на настоящих папках проектов
// (UIP-D5, UIP-D6, UIP-D7; C13, C18, E4).
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createProjectStore, type ProjectStore } from "./project-store"
import type { UiViewSwitchRequest } from "./protocol"
import { copyUiProfiles, FINISHED_COPY_NAME, UiProfileStoreError, UNFINISHED_COPY_NAME } from "./ui-profile-store"
import { createUiViewSwitch, type UiViewSwitch } from "./ui-view-switch"

const LAYOUT = { open: ["tracks"], height: 320 }
const WAVE = { mode: "rms" }
const SCROLL = { left: 12 }
const TARGET = { name: "Студия", values: { "follow-viewport": "off" } }
const PREVIOUS = { "follow-viewport": "on" }
const ALL: UiViewSwitchRequest = { scope: "all", target: TARGET, previous: PREVIOUS }
const OWN = { "panel-layout": "{}", "tracks-waveform": "{}" }
const one = (aId: string): UiViewSwitchRequest => ({ scope: "project", projectId: aId, ownView: OWN, target: TARGET, previous: PREVIOUS })

let root = ""
let projects: ProjectStore
let view: UiViewSwitch

const copyPath = (aName: string): string => join(root, "ui-profiles", aName)
const projectFile = (aId: string): string => join(root, "projects", aId, "project.scp.json")
const readProject = (aId: string): { updatedAt: string; sections: Record<string, unknown> } =>
  JSON.parse(readFileSync(projectFile(aId), "utf8")) as { updatedAt: string; sections: Record<string, unknown> }
const sectionsOf = (aId: string): Record<string, unknown> => readProject(aId).sections

const sourceOf = (aName: string): string => join(root, "files", `${aName}.gnaural`)
const open = async (aName: string, aSections: Readonly<Record<string, unknown>> = {}): Promise<string> => {
  if (!existsSync(sourceOf(aName))) writeFileSync(sourceOf(aName), `<?xml version="1.0"?>\n<schedule>\n<title>${aName}</title>\n</schedule>\n`)
  const { id } = await projects.openProject(sourceOf(aName))
  for (const [section, value] of Object.entries(aSections)) await projects.putSection(id, section, value)
  return id
}
const refusal = async (aJob: Promise<unknown>): Promise<number> => {
  try {
    await aJob
  } catch (error) {
    if (error instanceof UiProfileStoreError) return error.status
    throw error
  }
  return 0
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "uip22-"))
  mkdirSync(join(root, "files"))
  projects = createProjectStore({ resolveUserDataRoot: () => root })
  view = createUiViewSwitch({ resolveUserDataRoot: () => root, projectStore: projects })
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe("применение", () => {
  test("у всех: свой вид убран, прочие секции и updatedAt целы; возврат — файлы проектов прежние", async () => {
    const a = await open("a", { panelLayout: LAYOUT, waveform: WAVE, overallGraphs: [1], scroll: SCROLL })
    const b = await open("b", { waveform: WAVE })
    const c = await open("c", { scroll: SCROLL })
    const before = [a, b, c].map(readProject)
    await Bun.sleep(5)

    const begun = await view.begin(ALL)
    expect(begun.skipped).toBe(0)
    expect([a, b, c].map(sectionsOf)).toEqual([{ scroll: SCROLL }, {}, { scroll: SCROLL }])
    expect([a, b, c].map((aId) => readProject(aId).updatedAt)).toEqual(before.map((aProject) => aProject.updatedAt))
    expect(await view.state()).toEqual({ state: "unfinished", takenAt: begun.takenAt, target: TARGET, previous: PREVIOUS, commonKept: false })

    await view.settle("applied", begun.takenAt)
    expect(await view.state()).toEqual({ state: "finished", takenAt: begun.takenAt, target: TARGET, previous: PREVIOUS, commonKept: false })

    expect(await view.giveBack()).toEqual({ takenAt: begun.takenAt, skipped: 0 })
    expect([a, b, c].map(readProject)).toEqual(before)
    expect((await view.state()).state).toBe("finished")
    await view.settle("returned", begun.takenAt)
    expect(await view.state()).toEqual({ state: "none" })
  })

  test("«none» не трогает никого", async () => {
    const a = await open("a", { waveform: WAVE })
    const b = await open("b", { waveform: WAVE })
    const none = await view.begin({ scope: "none", target: TARGET, previous: PREVIOUS })
    expect([a, b].map(sectionsOf)).toEqual([{ waveform: WAVE }, { waveform: WAVE }])
    await view.settle("applied", none.takenAt)
  })

  test("к одному (UIP-D15): его вид — из профиля, остальные не тронуты; возврат отдаёт прежний, и свой тоже", async () => {
    const a = await open("a", { waveform: WAVE })
    const b = await open("b", { waveform: WAVE, panelLayout: LAYOUT, scroll: SCROLL })
    const first = await view.begin(one(b))
    expect([a, b].map(sectionsOf)).toEqual([{ waveform: WAVE }, { scroll: SCROLL, ownView: OWN }])
    expect(await view.state()).toMatchObject({ state: "unfinished", commonKept: true })
    await view.settle("applied", first.takenAt)
    expect((await projects.openProject(sourceOf("b"))).ownView).toEqual(OWN)
    expect(Object.keys(await projects.openProject(sourceOf("a")))).not.toContain("ownView")

    await Bun.sleep(2)
    const second = await view.begin({ ...one(b), ownView: {} } as UiViewSwitchRequest)
    expect(sectionsOf(b)).toEqual({ scroll: SCROLL, ownView: {} })
    await view.giveBack()
    await view.settle("returned", second.takenAt)
    expect([a, b].map(sectionsOf)).toEqual([{ waveform: WAVE }, { scroll: SCROLL, ownView: OWN }])
    await view.giveBack()
    expect(sectionsOf(b)).toEqual({ scroll: SCROLL, waveform: WAVE, panelLayout: LAYOUT })
  })

  test("«ко всем» снимает и свой вид", async () => {
    const a = await open("a", { ownView: OWN, scroll: SCROLL })
    await view.begin(ALL)
    expect(sectionsOf(a)).toEqual({ scroll: SCROLL })
    await view.giveBack()
    expect(sectionsOf(a)).toEqual({ ownView: OWN, scroll: SCROLL })
  })

  test("вид, закреплённый за проектом после применения, возврат снимает", async () => {
    const a = await open("a")
    await view.begin(ALL)
    await projects.putSection(a, "waveform", { mode: "peak" })
    await view.giveBack()
    expect(sectionsOf(a)).toEqual({})
  })
})

describe("проект, которому отказано, сосчитан и не останавливает остальные", () => {
  test("испорченный и удалённый при применении", async () => {
    const broken = await open("a", { waveform: WAVE })
    const good = await open("b", { waveform: WAVE })
    writeFileSync(projectFile(broken), "{nope")
    expect((await view.begin(ALL)).skipped).toBe(1)
    expect(sectionsOf(good)).toEqual({})
    // Не отодвинут в сторону: файл ждёт владельца там, где лежал.
    expect(readFileSync(projectFile(broken), "utf8")).toBe("{nope")

    await view.giveBack()
    await projects.deleteProject(good)
    await view.settle("returned", (await view.state() as { takenAt: string }).takenAt)
    // Единственному, к кому применяли, отказ — не «применено, один пропущен»; следов нет, причина не 409.
    expect(await refusal(view.begin(one(good)))).toBe(503)
    expect(await refusal(view.begin(one(broken)))).toBe(503)
    expect(await view.state()).toEqual({ state: "none" })
  })

  test.if(process.platform === "win32")("к одному: не записалось — отказ без копии; при возврате копия ждёт следующей попытки", async () => {
    const held = await open("a", { waveform: WAVE })
    const locked = async (aJob: () => Promise<unknown>): Promise<number> => {
      chmodSync(projectFile(held), 0o444)
      try {
        return await refusal(aJob())
      } finally {
        chmodSync(projectFile(held), 0o666)
      }
    }
    expect(await locked(() => view.begin(one(held)))).toBe(503)
    expect(await view.state()).toEqual({ state: "none" })
    expect(sectionsOf(held)).toEqual({ waveform: WAVE })

    await view.begin(one(held))
    expect(await locked(() => view.giveBack())).toBe(503)
    expect((await view.state()).state).toBe("unfinished")
    expect(sectionsOf(held)).toEqual({ ownView: OWN })
    expect((await view.giveBack()).skipped).toBe(0)
    expect(sectionsOf(held)).toEqual({ waveform: WAVE })
  })

  test("к одному: оборвано — доводится с тем же видом; удалённый проект копию не запирает", async () => {
    const a = await open("a", { waveform: WAVE })
    await view.begin(one(a))
    await projects.swapSections(a, { ownView: null, waveform: WAVE })
    expect((await view.resume()).skipped).toBe(0)
    expect(sectionsOf(a)).toEqual({ ownView: OWN })
    await projects.deleteProject(a)
    expect((await view.resume()).skipped).toBe(1)
    expect((await view.giveBack()).skipped).toBe(1)
  })

  test("копия прежней программы, без сведений о своём виде, читается: общий вид был заменён", async () => {
    const a = await open("a", { waveform: WAVE })
    const { takenAt } = await view.begin(one(a))
    const copy = JSON.parse(readFileSync(copyPath(UNFINISHED_COPY_NAME), "utf8")) as Record<string, unknown>
    delete copy.ownView
    writeFileSync(copyPath(UNFINISHED_COPY_NAME), JSON.stringify(copy))
    expect(await view.state()).toMatchObject({ takenAt, commonKept: false })
  })

  test.if(process.platform === "win32")("занятый на запись", async () => {
    const held = await open("a", { waveform: WAVE })
    const good = await open("b", { waveform: WAVE })
    chmodSync(projectFile(held), 0o444)
    try {
      expect((await view.begin(ALL)).skipped).toBe(1)
      expect([held, good].map(sectionsOf)).toEqual([{ waveform: WAVE }, {}])
    } finally {
      chmodSync(projectFile(held), 0o666)
    }
    // Освободился — доведение убирает и у него.
    expect((await view.resume()).skipped).toBe(0)
    expect(sectionsOf(held)).toEqual({})
  })

  test("возврат: удалённый и переименованный сосчитаны, открытый заново найден по пути, без своего вида — не в счёт", async () => {
    const deleted = await open("a", { waveform: WAVE })
    const renamed = await open("b", { waveform: WAVE })
    const reopened = await open("c", { waveform: WAVE })
    const plain = await open("d")
    const stays = await open("e", { waveform: WAVE })
    await view.begin(ALL)
    await projects.deleteProject(deleted)
    await projects.deleteProject(plain)
    // Файл переименован вне программы и открыт под новым именем: прежний проект удалён вместе со старым именем.
    await projects.deleteProject(renamed)
    const other = await open("b2")
    // Тот же файл под другим id: проект пришёл импортом или привязкой.
    const moved = "moved-0123abcd"
    mkdirSync(join(root, "projects", moved))
    writeFileSync(projectFile(moved), readFileSync(projectFile(reopened), "utf8"))
    rmSync(join(root, "projects", reopened), { recursive: true })

    expect((await view.giveBack()).skipped).toBe(2)
    expect([moved, stays, other].map(sectionsOf)).toEqual([{ waveform: WAVE }, { waveform: WAVE }, {}])
  })
})

describe("копия", () => {
  test("не записалась — ни у кого ничего не убрано", async () => {
    const a = await open("a", { waveform: WAVE })
    writeFileSync(join(root, "ui-profiles"), "занято файлом")
    expect(await view.begin(ALL).then(() => "done", () => "refused")).toBe("refused")
    expect(sectionsOf(a)).toEqual({ waveform: WAVE })
  })

  test("обрыв посреди: новое применение отвергнуто, копия цела; довести и вернуть можно", async () => {
    const ids = [await open("a", { waveform: WAVE }), await open("b", { waveform: WAVE }), await open("c", { waveform: WAVE })]
    // Сервер «умер» на втором проекте: его правка не кончается никогда.
    let calls = 0
    const reached = Promise.withResolvers<void>()
    const dying = createUiViewSwitch({
      resolveUserDataRoot: () => root,
      projectStore: {
        readOwnSections: (...aArgs) => projects.readOwnSections(...aArgs),
        swapSections: (...aArgs) => {
          calls += 1
          if (calls === 1) return projects.swapSections(...aArgs)
          reached.resolve()
          return new Promise<void>(() => undefined)
        },
      },
    })
    void dying.begin(ALL)
    await reached.promise
    expect(ids.filter((aId) => "waveform" in sectionsOf(aId)).length).toBe(2)

    const copy = readFileSync(copyPath(UNFINISHED_COPY_NAME), "utf8")
    expect((await view.state()).state).toBe("unfinished")
    expect(await refusal(view.begin(ALL))).toBe(409)
    expect(readFileSync(copyPath(UNFINISHED_COPY_NAME), "utf8")).toBe(copy)

    expect((await view.resume()).skipped).toBe(0)
    expect(ids.map(sectionsOf)).toEqual([{}, {}, {}])
    expect((await view.giveBack()).skipped).toBe(0)
    expect(ids.map(sectionsOf)).toEqual([{ waveform: WAVE }, { waveform: WAVE }, { waveform: WAVE }])
  })

  test("законченная заменяется следующей законченной, а возврат из незаконченной её оставляет", async () => {
    const first = await view.begin(ALL)
    await view.settle("applied", first.takenAt)
    await Bun.sleep(2)
    const second = await view.begin(ALL)
    await view.giveBack()
    await view.settle("returned", second.takenAt)
    expect(await view.state()).toMatchObject({ state: "finished", takenAt: first.takenAt })

    await Bun.sleep(2)
    const third = await view.begin(ALL)
    // Повтор запроса о прежней копии новую не трогает.
    await view.settle("applied", first.takenAt)
    await view.settle("returned", second.takenAt)
    expect(await view.state()).toMatchObject({ state: "unfinished", takenAt: third.takenAt })
    await view.settle("applied", third.takenAt)
    expect(await view.state()).toMatchObject({ state: "finished", takenAt: third.takenAt })
    expect(readdirSync(join(root, "ui-profiles"))).toEqual([FINISHED_COPY_NAME])
  })

  test("испорченная отложена в сторону и не запирает профили навсегда; возвращать нечего — 404", async () => {
    mkdirSync(join(root, "ui-profiles"))
    writeFileSync(copyPath(UNFINISHED_COPY_NAME), "{nope")
    expect(await view.state()).toEqual({ state: "none" })
    expect(readdirSync(join(root, "ui-profiles"))).toEqual([expect.stringMatching(/^previous-view\.unfinished\.broken-\d+$/)])
    expect(await refusal(view.giveBack())).toBe(404)
    expect(await refusal(view.resume())).toBe(404)
  })

  test("переезжает вместе с папкой данных; занятое там место не трогается", async () => {
    const { takenAt } = await view.begin(ALL)
    const to = join(root, "other")
    await copyUiProfiles(root, to)
    const there = createUiViewSwitch({ resolveUserDataRoot: () => to, projectStore: createProjectStore({ resolveUserDataRoot: () => to }) })
    expect(await there.state()).toMatchObject({ state: "unfinished", takenAt })

    await view.settle("returned", takenAt)
    await Bun.sleep(2)
    await view.begin(ALL)
    await copyUiProfiles(root, to)
    expect(await there.state()).toMatchObject({ state: "unfinished", takenAt })
  })
})
