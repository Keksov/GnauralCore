// ui-profiles UIP2.1 — замки хранилища профилей вида, на настоящей папке (UIP-D4, UIP-D9, C17).
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { serializeUiProfile } from "../ui/ui-profiles/profile-file"
import { configureDiagnosticsDir } from "./diagnostics-dir"
import type { UiProfile } from "./protocol"
import { copyUiProfiles, createUiProfileStore, OWN_DEFAULT_NAME, UiProfileStoreError, type UiProfileStore } from "./ui-profile-store"

const AT = "2027-01-02T10:00:00.000Z"
const profile = (aName: string, aValue = "1"): UiProfile => ({ name: aName, savedAt: AT, values: { "gtrack-base-scale": aValue } })

let root = ""
let store: UiProfileStore
const dir = (): string => join(root, "ui-profiles")
const files = (aDir = dir()): string[] => (existsSync(aDir) ? readdirSync(aDir).sort() : [])
const put = (aFile: string, aText: string): void => {
  mkdirSync(dir(), { recursive: true })
  writeFileSync(join(dir(), aFile), aText)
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
  root = mkdtempSync(join(tmpdir(), "uip21-"))
  configureDiagnosticsDir(join(root, "logs"))
  store = createUiProfileStore({ resolveUserDataRoot: () => root })
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe("профили в папке данных", () => {
  test("сохранить, прочитать, переименовать, удалить; папки нет — список пуст", async () => {
    expect(await store.list()).toEqual({ profiles: [], default: "none", defaultIsOwn: false })
    await store.save(profile("  Студия "), false)
    expect(files()).toEqual(["Студия.json"])
    expect(await store.read("Студия")).toEqual(profile("Студия"))
    await store.rename("Студия", "Дом")
    expect(files()).toEqual(["Дом.json"])
    expect((JSON.parse(readFileSync(join(dir(), "Дом.json"), "utf8")) as UiProfile).name).toBe("Дом")
    await store.remove("Дом")
    expect(files()).toEqual([])
    expect(await refusal(store.read("Дом"))).toBe(404)
    expect(await refusal(store.remove("Дом"))).toBe(404)
    expect(await refusal(store.rename("Дом", "Иной"))).toBe(404)
  })

  test("негодное имя отвергнуто и ничего не пишет", async () => {
    const bad = ["", "  ", ".", "..", "a/b", "x".repeat(101), ...(process.platform === "win32" ? ["a?b", "CON", "a\\b"] : [])]
    // «.» и «..» с расширением — обычные имена файлов на Linux и macOS; Windows их принимает тоже («..json»).
    const refused = bad.filter((aName) => aName !== "." && aName !== "..")
    for (const name of refused) expect(`${name}: ${await refusal(store.save(profile(name), true))}`).toBe(`${name}: 400`)
    expect(files()).toEqual([])
    await store.save(profile("Есть"), false)
    for (const name of refused) expect(await refusal(store.rename("Есть", name))).toBe(400)
    expect(files()).toEqual(["Есть.json"])
    // Имя из запроса не выводит из папки: ищут среди лежащих в ней.
    writeFileSync(join(root, "чужой.json"), serializeUiProfile(profile("чужой")))
    expect(await refusal(store.read("../чужой"))).toBe(404)
    expect(await refusal(store.remove("../чужой"))).toBe(404)
  })

  test("имена, разные только регистром, — одно имя; поверх — только с согласия", async () => {
    await store.save(profile("Мой вид", "1"), false)
    expect(await refusal(store.save(profile("МОЙ ВИД", "2"), false))).toBe(409)
    expect(await store.read("мой вид")).toEqual(profile("Мой вид", "1"))
    await store.save(profile("МОЙ ВИД", "2"), true)
    expect(files()).toEqual(["МОЙ ВИД.json"])
    expect(await store.read("мой вид")).toEqual(profile("МОЙ ВИД", "2"))
    // Сменить регистр у себя же можно, занять чужое имя — нет.
    await store.rename("МОЙ ВИД", "Мой вид")
    expect(files()).toEqual(["Мой вид.json"])
    await store.save(profile("Второй"), false)
    expect(await refusal(store.rename("Второй", "мой ВИД"))).toBe(409)
    expect(files()).toEqual(["Второй.json", "Мой вид.json"])
  })

  test("две записи разом под одним именем: одна прошла, другой отказано", async () => {
    const results = await Promise.all(["Вид", "ВИД"].map((aName) => refusal(store.save(profile(aName), false))))
    expect(results.sort()).toEqual([0, 409])
    expect(files()).toHaveLength(1)
  })

  test("битый файл и файл новой программы остаются в списке с причиной и не роняют его", async () => {
    await store.save(profile("Годный"), false)
    put("Битый.json", "{")
    put("Новый.json", serializeUiProfile(profile("x")).replace('"schemaVersion": 1', '"schemaVersion": 2'))
    put("заметка.txt", "не профиль")
    mkdirSync(join(dir(), "папка.json"))
    expect((await store.list()).profiles).toEqual([
      { name: "Битый", savedAt: null, problem: "not-a-profile" },
      { name: "Годный", savedAt: AT, problem: null },
      { name: "Новый", savedAt: null, problem: "newer-version" },
    ])
    expect(await refusal(store.read("Битый"))).toBe(422)
    expect(await refusal(store.rename("Битый", "Иной"))).toBe(422)
    // Негодный можно убрать и можно записать поверх.
    await store.remove("Битый")
    await store.save(profile("Новый"), true)
    expect((await store.list()).profiles.map((aEntry) => aEntry.problem)).toEqual([null, null])
  })
})

describe("профиль по умолчанию", () => {
  test("действия над списком его файла не достают: ни запись, ни переименование, ни удаление его файла не достают", async () => {
    const path = join(root, "default-ui-profile.json")
    const text = serializeUiProfile(profile("По умолчанию", "log"))
    writeFileSync(path, text)
    store = createUiProfileStore({ resolveUserDataRoot: () => root, defaultProfilePath: path })
    expect(await store.readDefault()).toEqual({ state: "ready", profile: profile("По умолчанию", "log") })
    expect(await store.list()).toEqual({ profiles: [], default: "ready", defaultIsOwn: false })
    expect(await refusal(store.remove("По умолчанию"))).toBe(404)
    expect(await refusal(store.rename("default-ui-profile", "x"))).toBe(404)
    await store.save(profile("По умолчанию", "linear"), true)
    await store.save(profile("default-ui-profile", "linear"), true)
    expect(readFileSync(path, "utf8")).toBe(text)
  })

  // UIP-D17
  test("свой поверх заводского: файл хоста прежний, в списке профилей своего нет; удалён — снова заводской", async () => {
    const path = join(root, "default-ui-profile.json")
    const text = serializeUiProfile(profile("Заводской", "log"))
    writeFileSync(path, text)
    const options = { resolveUserDataRoot: () => root, defaultProfilePath: path }
    store = createUiProfileStore(options)
    expect(await refusal(store.removeOwnDefault())).toBe(404)
    expect(await store.saveDefault(profile("По умолчанию", "linear"))).toEqual(profile("Заводской", "linear"))
    expect(await store.readDefault()).toEqual({ state: "ready", profile: profile("Заводской", "linear") })
    expect(await store.list()).toEqual({ profiles: [], default: "ready", defaultIsOwn: true })
    expect([files(), readFileSync(path, "utf8")]).toEqual([[OWN_DEFAULT_NAME], text])
    // Рабочее место делит папку данных с установленной программой и показывает свой файл.
    expect(await createUiProfileStore({ ...options, isDefaultSavedInPlace: true }).readDefault()).toEqual({ state: "ready", profile: profile("Заводской", "log") })
    // Испорченный свой не отнимает заводского, и его можно записать заново.
    put(OWN_DEFAULT_NAME, "{")
    expect(await store.list()).toEqual({ profiles: [], default: "ready", defaultIsOwn: false })
    await store.saveDefault(profile("x", "db"))
    // Свой переезжает вместе с папкой данных.
    const next = join(root, "next")
    await copyUiProfiles(root, next)
    expect(files(join(next, "ui-profiles"))).toEqual([OWN_DEFAULT_NAME])
    await store.removeOwnDefault()
    expect(await store.readDefault()).toEqual({ state: "ready", profile: profile("Заводской", "log") })
  })

  test("рабочее место: переписан сам файл хоста, в папке данных ничего; за забором записи — отказ; файла у хоста нет — отказ", async () => {
    const path = join(root, "default-ui-profile.json")
    const text = serializeUiProfile(profile("Заводской", "log"))
    writeFileSync(path, text)
    const options = { resolveUserDataRoot: () => root, defaultProfilePath: path, isDefaultSavedInPlace: true }
    const fence = join(root, "fence")
    mkdirSync(fence)
    expect(await refusal(createUiProfileStore({ ...options, writeFenceRoot: fence }).saveDefault(profile("x", "linear")))).toBe(403)
    expect(readFileSync(path, "utf8")).toBe(text)
    store = createUiProfileStore(options)
    await store.saveDefault(profile("x", "linear"))
    expect(readFileSync(path, "utf8")).toBe(serializeUiProfile(profile("Заводской", "linear")))
    expect([files(), (await store.list()).defaultIsOwn]).toEqual([[], false])
    expect(await refusal(createUiProfileStore({ resolveUserDataRoot: () => root }).saveDefault(profile("x")))).toBe(404)
  })

  test("объявлен, но не читается: так и сказано, причина — одной строкой в журнале", async () => {
    const path = join(root, "default-ui-profile.json")
    store = createUiProfileStore({ resolveUserDataRoot: () => root, defaultProfilePath: path })
    expect(await store.readDefault()).toEqual({ state: "unreadable" })
    expect((await store.list()).default).toBe("unreadable")
    writeFileSync(path, "{")
    expect(await store.readDefault()).toEqual({ state: "unreadable" })
    const log = join(root, "logs", "ui-profiles.log")
    const lines = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [])
    for (let i = 0; i < 100 && lines().length < 2; i++) await Bun.sleep(10)
    expect(lines()).toHaveLength(2)
    expect(lines()[0]).toContain("ENOENT")
    expect(lines()[1]).toContain("not-a-profile")
  })
})

test("перенос папки данных: свободные имена скопированы, занятые и прежняя папка нетронуты", async () => {
  const next = join(root, "next")
  await copyUiProfiles(root, next) // переносить нечего — папка не заводится
  expect(existsSync(next)).toBe(false)
  await store.save(profile("Дом", "старый"), false)
  await store.save(profile("Студия"), false)
  const target = createUiProfileStore({ resolveUserDataRoot: () => next })
  await target.save(profile("ДОМ", "новый"), false)
  await copyUiProfiles(root, next)
  expect(files(join(next, "ui-profiles"))).toEqual(["ДОМ.json", "Студия.json"])
  expect(await target.read("дом")).toEqual(profile("ДОМ", "новый"))
  expect(files()).toEqual(["Дом.json", "Студия.json"])
  await copyUiProfiles(root, root)
  expect(files()).toEqual(["Дом.json", "Студия.json"])
})
