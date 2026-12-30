// linux-macos LMX6.3, LMX6.5, LMX6.8 (LMX-D14, LMX-D17): правила путей каждой ОС. Чистая часть — все три формы под любой
// системой; наблюдатель за файлом — на настоящей ФС той системы, где идёт прогон.
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, describe, expect, test } from "bun:test"

import { absolutizeScheduleRefs } from "./gnaural-schedule-refs"
import { LOCAL_NAME_MAX_LENGTH, localFolderNameProblem } from "./local-name-rule"
import { pathPlatformOf } from "./path-platform"
import { revealCommand } from "./routes/projects"
import { projectIdentityKey } from "./project-store"
import { createScheduleWatcher } from "./schedule-watcher"

const windows = pathPlatformOf("win32")
const linux = pathPlatformOf("linux")
const macos = pathPlatformOf("darwin")

const pcm = (aPath: string): string => `<voice><id>0</id><type>2</type><description>${aPath}</description></voice>`
const preparse = (aPath: string): string => `<entry type="preparse" generator="${aPath}" duration="1"/>`

describe("ссылки расписания в рабочей копии", () => {
  test("Linux и macOS: относительная — от папки исходника через «/»; абсолютная — как есть", () => {
    for (const paths of [linux, macos]) {
      expect(absolutizeScheduleRefs(pcm("wav/лес.wav"), "/home/u/Мои", paths)).toBe(pcm("/home/u/Мои/wav/лес.wav"))
      expect(absolutizeScheduleRefs(preparse("circle.exe"), "/home/u/", paths)).toBe(preparse("/home/u/circle.exe"))
      for (const whole of [pcm("/data/rain.wav"), preparse("/opt/gen")]) expect(absolutizeScheduleRefs(whole, "/home/u", paths)).toBe(whole)
    }
  })

  test("Linux и macOS: путь Windows остаётся собой — битая ссылка, а не файл в чужой папке", () => {
    for (const path of ["D:\\samples\\rain.wav", "\\\\nas\\s\\rain.wav"]) {
      expect(absolutizeScheduleRefs(pcm(path), "/home/u", linux)).toBe(pcm(path))
    }
  })

  test("Windows: ведущий «/» — по-прежнему относительный", () => {
    expect(absolutizeScheduleRefs(pcm("/rain.wav"), "C:\\m", windows)).toBe(pcm("C:\\m\\rain.wav"))
  })
})

describe("ключ проекта следует регистру ФС", () => {
  test("Windows и macOS: другой регистр — тот же проект; Linux — другой", () => {
    expect(projectIdentityKey("C:\\A\\X.gnaural", windows)).toBe(projectIdentityKey("c:/a/x.gnaural", windows))
    expect(projectIdentityKey("/A/X.gnaural", macos)).toBe(projectIdentityKey("/a/x.gnaural", macos))
    expect(projectIdentityKey("/A/X.gnaural", linux)).not.toBe(projectIdentityKey("/a/x.gnaural", linux))
    expect(projectIdentityKey("/a/b/../x.gnaural", linux)).toBe("/a/x.gnaural")
  })
})

describe("имя файла или папки", () => {
  test("Linux и macOS отвергают только своё: «/» и NUL", () => {
    for (const name of ["a:b", "CON", "имя.", "a?b", "a\\b"]) {
      expect(localFolderNameProblem(name, windows)).not.toBeNull()
      expect([name, localFolderNameProblem(name, linux), localFolderNameProblem(name, macos)]).toEqual([name, null, null])
    }
    for (const name of ["", ".", "..", "a/b", "a\0b"]) for (const paths of [linux, macos]) expect(localFolderNameProblem(name, paths)).not.toBeNull()
  })

  test("предел длины: Linux считает байты, Windows и macOS — знаки", () => {
    const cyrillic = "я".repeat(200)
    expect([localFolderNameProblem(cyrillic, windows), localFolderNameProblem(cyrillic, macos)]).toEqual([null, null])
    expect(localFolderNameProblem(cyrillic, linux)).toContain("bytes")
    for (const paths of [windows, macos, linux]) {
      expect(localFolderNameProblem("a".repeat(LOCAL_NAME_MAX_LENGTH), paths)).toBeNull()
      expect(localFolderNameProblem("a".repeat(LOCAL_NAME_MAX_LENGTH + 1), paths)).not.toBeNull()
    }
  })
})

describe("наблюдатель за расписанием (настоящая ФС)", () => {
  const dir = mkdtempSync(join(tmpdir(), "lmx68-watch-"))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  test("каждая запись «временный файл → переименование» замечена, а не только первая; сосед по папке не считается", async () => {
    const file = join(dir, "документ.gnaural")
    writeFileSync(file, "0")
    let changes = 0
    const watcher = createScheduleWatcher(() => { changes += 1 })
    watcher.watch(file)
    // Сообщение приходит через 300 мс тишины; ждём сам факт, а не срок.
    const changed = async (aAct: () => void): Promise<boolean> => {
      changes = 0
      aAct()
      for (let i = 0; i < 100 && changes === 0; i += 1) await Bun.sleep(50)
      return changes > 0
    }
    try {
      await Bun.sleep(400) // FSEvents macOS досылает создание файла
      for (const round of [1, 2, 3]) {
        const seen = await changed(() => {
          writeFileSync(join(dir, ".новое"), String(round))
          renameSync(join(dir, ".новое"), file)
        })
        expect([round, seen]).toEqual([round, true])
      }
      await Bun.sleep(400)
      changes = 0
      writeFileSync(join(dir, "сосед.gnaural"), "x")
      await Bun.sleep(700)
      expect(changes).toBe(0)
    } finally {
      watcher.dispose()
    }
  }, 30_000)
})

describe("revealCommand (LMX6.6)", () => {
  test("each system opens a folder with its own file manager", () => {
    expect(["win32", "darwin", "linux"].map((aName) => revealCommand(aName, "/d")[0])).toEqual(["explorer.exe", "open", "xdg-open"])
  })
})
