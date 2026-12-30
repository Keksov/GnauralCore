// project-temp-files PTF1.1: юниты на переписывание ссылок, резолвящихся относительно папки
// расписания. Список ссылок взят из GnauralSchedule.pas (PTF-D3), а не придуман: <description>
// PCM-голоса и атрибут generator у preparse-записи.
//
// Цена ошибки несимметрична: лишнее переписывание превратит подпись голоса в путь, а недостающее —
// оставит PCM-голос молчать. Поэтому проверки идут парами «переписали / не тронули».
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, sep } from "node:path"

import { describe, expect, test } from "bun:test"

import { absolutizeScheduleRefs, writeScheduleWorkCopy } from "./gnaural-schedule-refs"

const BASE = process.platform === "win32" ? "C:\\Users\\1\\Music\\ForestMeditation" : "/home/1/Music/ForestMeditation"

const voice = (aType: number, aDescription: string): string =>
  `<voice><id>0</id><type>${aType}</type><description>${aDescription}</description></voice>`

describe("absolutizeScheduleRefs", () => {
  test("PCM-голос: относительное имя wav становится абсолютным", () => {
    const out = absolutizeScheduleRefs(voice(2, "00Nature.wav"), BASE)
    expect(out).toContain(`<description>${BASE}${sep}00Nature.wav</description>`)
  })

  test("НЕ-PCM голос не трогается — там подпись, а не путь", () => {
    const xml = voice(0, "Meditative voice")
    expect(absolutizeScheduleRefs(xml, BASE)).toBe(xml)
  })

  test("уже абсолютный путь остаётся как есть (и буква диска, и UNC)", () => {
    const drive = voice(2, "D:\\samples\\rain.wav")
    const unc = voice(2, "\\\\nas\\samples\\rain.wav")
    expect(absolutizeScheduleRefs(drive, BASE)).toBe(drive)
    expect(absolutizeScheduleRefs(unc, BASE)).toBe(unc)
  })

  test("идемпотентность: второй вызов ничего не меняет", () => {
    const once = absolutizeScheduleRefs(voice(2, "00Nature.wav"), BASE)
    expect(absolutizeScheduleRefs(once, BASE)).toBe(once)
  })

  test("пустое описание и пустая база не трогаются", () => {
    const empty = voice(2, "")
    expect(absolutizeScheduleRefs(empty, BASE)).toBe(empty)
    const xml = voice(2, "00Nature.wav")
    expect(absolutizeScheduleRefs(xml, "   ")).toBe(xml)
  })

  test("подпапка сохраняется, разделители нормализуются", () => {
    const out = absolutizeScheduleRefs(voice(2, "samples/rain.wav"), `${BASE}${sep}`)
    expect(out).toContain(`<description>${BASE}${sep}samples/rain.wav</description>`)
  })

  test("preparse: атрибут generator становится абсолютным, остальные атрибуты целы", () => {
    const xml = '<entry type="preparse" generator="gen\\make.exe" duration="10"/>'
    const out = absolutizeScheduleRefs(xml, BASE)
    expect(out).toContain(`generator="${BASE}${sep}gen\\make.exe"`)
    expect(out).toContain('duration="10"')
  })

  test("не-preparse запись с атрибутом generator не трогается", () => {
    const xml = '<entry type="normal" generator="gen\\make.exe"/>'
    expect(absolutizeScheduleRefs(xml, BASE)).toBe(xml)
  })

  test("спецсимволы XML в пути экранируются", () => {
    const out = absolutizeScheduleRefs(voice(2, "R&amp;B loop.wav"), BASE)
    expect(out).toContain(`<description>${BASE}${sep}R&amp;B loop.wav</description>`)
  })

  test("30 PCM-голосов реального расписания переписываются все", () => {
    const xml = Array.from({ length: 30 }, (unused, i) =>
      voice(2, `${String(i).padStart(2, "0")}Nature.wav`)).join("\n")
    const out = absolutizeScheduleRefs(xml, BASE)
    expect([...out.matchAll(new RegExp(BASE.replace(/\\/g, "\\\\"), "g"))].length).toBe(30)
  })
})

describe("writeScheduleWorkCopy — размещение рабочей копии (PTF2.1)", () => {
  const sourceXml = voice(2, "00Nature.wav")

  test("папка проекта есть: копия там, ссылки абсолютные, исходная папка чиста", async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), "ptf-src-"))
    const projectTmp = await mkdtemp(join(tmpdir(), "ptf-prj-"))
    try {
      const source = join(sourceDir, "Schedule.gnaural")
      await writeFile(source, sourceXml)
      const copy = await writeScheduleWorkCopy(source, sourceXml, "sl", async () => projectTmp)

      expect(dirname(copy)).toBe(projectTmp)
      expect(await readFile(copy, "utf8")).toContain(`<description>${sourceDir}${sep}00Nature.wav</description>`)
      // Ровно то, что владелец видит глазами: рядом с его файлом ничего не появилось.
      expect((await readdir(sourceDir)).filter((aName) => aName.startsWith("."))).toEqual([])
    } finally {
      await rm(sourceDir, { recursive: true, force: true })
      await rm(projectTmp, { recursive: true, force: true })
    }
  })

  test("проекта нет: копия рядом с исходником и содержимое НЕ тронуто (PTF-D1)", async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), "ptf-src-"))
    try {
      const source = join(sourceDir, "Schedule.gnaural")
      await writeFile(source, sourceXml)
      const copy = await writeScheduleWorkCopy(source, sourceXml, "sl", async () => null)

      expect(dirname(copy)).toBe(sourceDir)
      expect(await readFile(copy, "utf8")).toBe(sourceXml)
    } finally {
      await rm(sourceDir, { recursive: true, force: true })
    }
  })

  test("резолвер бросил — рендер не падает, копия ложится рядом с исходником", async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), "ptf-src-"))
    try {
      const source = join(sourceDir, "Schedule.gnaural")
      const copy = await writeScheduleWorkCopy(source, sourceXml, "pm", async () => {
        throw new Error("недоступный корень данных")
      })
      expect(dirname(copy)).toBe(sourceDir)
    } finally {
      await rm(sourceDir, { recursive: true, force: true })
    }
  })
})
