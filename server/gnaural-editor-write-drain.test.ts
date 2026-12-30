// ЗАМОК new-project NP2.3 (NP-D5, шаг 2): `waitForWrites` — «очередь записей этого файла пуста».
//
// ЧТО СТЕРЕЖЁТСЯ. Сохранение здесь не атомарно одним вызовом: `commitValidatedContent` пишет
// временный файл РЯДОМ с документом (`.<имя>.gnaural.tmp-<uuid>.gnaural`), отдаёт его движку
// отдельным процессом на проверку и только потом делает `rename` поверх исходного. Между этими
// тремя шагами документ можно переименовать — и тогда `rename` сохранения ляжет на имя, которого
// уже нет: правка владельца исчезает молча, а рядом с проектом остаётся `.tmp-…`.
//
// ПОЧЕМУ СОХРАНЕНИЕ НЕ ЖДУТ. `await` у вызова превратил бы замок в проверку, которая истинна сама
// по себе (запись и так закончилась). Ждут ровно `waitForWrites` — и спрашивают у ДИСКА, дождался
// ли он: в полёте сохранение живёт десятки миллисекунд (запуск Gnaural.exe), так что реализация
// без дренажа видна невооружённым глазом.
//
// ПОЧЕМУ ЧЕРЕЗ ЖИВОЙ ДВИЖОК. Проверку сохранённого делает не наш код, а Gnaural.exe: без него
// никакой записи не происходит вовсе. Отсутствие exe — пропуск, как в gnaural-cyrillic-path.
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { createGnauralEditorStore } from "./gnaural-editor-store"
import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const { gnauralExePath } = resolveGnauralExecutablePath()
const canRun = gnauralExeLocksEnabled("gnaural-editor-write-drain.test.ts")

/** Минимальное расписание, которое движок принимает: один binaural-голос и терминальная entry. */
const scheduleXml = (aBaseFreq: number): string => [
  '<?xml version="1.0" encoding="UTF-8"?>',
  "<gnaural>",
  "  <title>дренаж</title>",
  "  <author></author>",
  "  <schedule_description></schedule_description>",
  "  <loops>1</loops>",
  "  <overallvolume_left>1</overallvolume_left>",
  "  <overallvolume_right>1</overallvolume_right>",
  "  <stereoswap>0</stereoswap>",
  "  <mindwave_cyclic>0</mindwave_cyclic>",
  "  <voice>",
  "    <id>0</id>",
  "    <type>0</type>",
  "    <description></description>",
  "    <voice_mute>0</voice_mute>",
  "    <voice_mono>0</voice_mono>",
  "    <entries>",
  `      <entry duration="60" basefreq="${aBaseFreq}" beatfreq="10" volume_left="0.5" volume_right="0.4"/>`,
  `      <entry duration="0" basefreq="${aBaseFreq}" beatfreq="10" volume_left="0.5" volume_right="0.4"/>`,
  "    </entries>",
  "  </voice>",
  "</gnaural>",
  "",
].join("\n")

const temps: string[] = []

afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const seedDocument = (aBaseFreq: number): { readonly dir: string; readonly path: string } => {
  const dir = mkdtempSync(join(tmpdir(), "editor-write-drain-"))
  temps.push(dir)
  const path = join(dir, "Расписание.gnaural")
  writeFileSync(path, scheduleXml(aBaseFreq), "utf8")
  return { dir, path }
}

describe.if(canRun)("waitForWrites — дренаж очереди записей документа (NP2.3 / NP-D5)", () => {
  test("сохранение В ПОЛЁТЕ: после waitForWrites новые байты на диске и ни одного .tmp- рядом", async () => {
    const { dir, path } = seedDocument(200)
    const store = createGnauralEditorStore(dir)
    const before = await store.loadDocument(path, [dir])

    // Намеренно БЕЗ await — ровно так запись и застаёт переименование.
    const pending = store.saveDocument({ path, content: scheduleXml(210), expectedModifiedAtMs: before.modifiedAtMs }, [dir])

    await store.waitForWrites(path)

    // Правка ЦЕЛИКОМ на диске под своим именем, половины операции рядом не осталось: переименовать
    // документ после этого можно, ничего не потеряв.
    expect(readFileSync(path, "utf8")).toBe(scheduleXml(210))
    expect(readdirSync(dir)).toEqual(["Расписание.gnaural"])

    expect((await pending).changed).toBe(true)
  })

  test.if(process.platform !== "linux")("ключ тот же, что у замка записи: путь в другом регистре ждёт ТУ ЖЕ очередь", async () => {
    const { dir, path } = seedDocument(300)
    const store = createGnauralEditorStore(dir)
    const before = await store.loadDocument(path, [dir])

    const pending = store.saveDocument({ path, content: scheduleXml(310), expectedModifiedAtMs: before.modifiedAtMs }, [dir])

    // Сервер сравнивает пути свёрткой регистра (PR-D2), и стор обязан ключевать очередь так же:
    // иначе дренаж перед переименованием ждал бы пустую очередь чужого ключа и возвращался сразу.
    await store.waitForWrites(path.toUpperCase())

    expect(readFileSync(path, "utf8")).toBe(scheduleXml(310))
    expect(readdirSync(dir)).toEqual(["Расписание.gnaural"])

    expect((await pending).changed).toBe(true)
  })
})
