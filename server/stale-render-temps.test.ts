// F-0011: сборка осиротевших рабочих копий рендера. Тест держит ОБЕ стороны: наш мусор уходит,
// чужое и незавершённое остаётся. Ошибка во вторую сторону — удаление файла владельца, поэтому
// негативных проверок здесь больше, чем позитивных.
import { mkdtemp, readdir, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { STALE_RENDER_TEMP_MS, sweepStaleRenderTemps } from "./stale-render-temps"

const roots: string[] = []
afterEach(async () => {
  const { rm } = await import("node:fs/promises")
  await Promise.all(roots.splice(0).map((aRoot) => rm(aRoot, { recursive: true, force: true }).catch(() => undefined)))
})

const UUID = "f6caf737-1efa-4605-b534-993bdae0b789"
const NOW = 1_800_000_000_000
/** Такого процесса нет: номера Windows до миллиардов не доходят. */
const DEAD_PID = 4_000_000_000

const makeDir = async (aNames: readonly string[], aAgeMs = STALE_RENDER_TEMP_MS * 2): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "render-temps-"))
  roots.push(dir)
  for (const name of aNames) {
    const path = join(dir, name)
    await writeFile(path, "<gnaural/>")
    const at = new Date(NOW - aAgeMs)
    await utimes(path, at, at)
  }
  return dir
}

describe("sweepStaleRenderTemps (F-0011)", () => {
  test("осиротевшие рабочие копии рендера удаляются", async () => {
    const dir = await makeDir([
      `.solo-${DEAD_PID}-${UUID}.gnaural`,
      `.solor-${DEAD_PID}-${UUID}.gnaural`,
      `.sl-${DEAD_PID}-${UUID}.gnaural`,
      `.pm-${DEAD_PID}-${UUID}.gnaural`,
      "ForestMeditation.gnaural",
    ])
    const swept = await sweepStaleRenderTemps(join(dir, "ForestMeditation.gnaural"), NOW)
    expect(swept.removed).toBe(4)
    expect(await readdir(dir)).toEqual(["ForestMeditation.gnaural"])
  })

  test("НЕГАТИВНЫЙ: свежая копия не трогается — рендер может быть в полёте", async () => {
    const dir = await makeDir([`.solo-${DEAD_PID}-${UUID}.gnaural`, "ForestMeditation.gnaural"], 1000)
    const swept = await sweepStaleRenderTemps(join(dir, "ForestMeditation.gnaural"), NOW)
    expect(swept.removed).toBe(0)
    expect((await readdir(dir)).length).toBe(2)
  })

  test("НЕГАТИВНЫЙ: атомарный временный файл РЕДАКТОРА не трогается — в нём может лежать несохранённая правка", async () => {
    const editorTemp = `.ForestMeditation.gnaural.tmp-${UUID}.gnaural`
    const dir = await makeDir([editorTemp, "ForestMeditation.gnaural"])
    const swept = await sweepStaleRenderTemps(join(dir, "ForestMeditation.gnaural"), NOW)
    expect(swept.removed).toBe(0)
    expect((await readdir(dir)).sort()).toEqual([editorTemp, "ForestMeditation.gnaural"].sort())
  })

  test("НЕГАТИВНЫЙ: чужие скрытые файлы и обычные расписания не трогаются", async () => {
    const names = [
      ".hidden-notes.gnaural",           // чужой скрытый файл
      ".solo-backup.gnaural",            // похоже на наш префикс, но без pid+uuid
      `.solo-${DEAD_PID}-${UUID}.wav`,           // не расписание
      "ForestMeditation.gnaural",
      "solo-664.gnaural",                 // без точки — обычный файл
    ]
    const dir = await makeDir(names)
    const swept = await sweepStaleRenderTemps(join(dir, "ForestMeditation.gnaural"), NOW)
    expect(swept.removed).toBe(0)
    expect((await readdir(dir)).sort()).toEqual([...names].sort())
  })

  // LAD2.5: на машине без свободного процессора рендер стоит минутами; его копию удалять нельзя, сколько бы ей ни было.
  test("НЕГАТИВНЫЙ: копия живого сервера не трогается и старой — движок мог её ещё не прочесть", async () => {
    const dir = await makeDir([`.solo-${process.pid}-${UUID}.gnaural`, "ForestMeditation.gnaural"])
    const swept = await sweepStaleRenderTemps(join(dir, "ForestMeditation.gnaural"), NOW)
    expect(swept.removed).toBe(0)
    expect((await readdir(dir)).length).toBe(2)
  })

  test("номер достался другому процессу: он рождён ПОСЛЕ копии — копия брошенная, удаляется", async () => {
    // Копия на час старше этого процесса.
    const dir = await makeDir([`.solo-${process.pid}-${UUID}.gnaural`, "ForestMeditation.gnaural"], NOW - (Date.now() - process.uptime() * 1000 - 3_600_000))
    const swept = await sweepStaleRenderTemps(join(dir, "ForestMeditation.gnaural"), NOW)
    expect(swept.removed).toBe(1)
  })

  test("несуществующий каталог не роняет вызов", async () => {
    const swept = await sweepStaleRenderTemps(join(tmpdir(), "no-such-dir-f0011", "x.gnaural"), NOW)
    expect(swept.removed).toBe(0)
  })
})
