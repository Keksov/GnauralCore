// Замок флагов сборки движка (план MindWaveCore/docs/gnaural-render-speed, GRS-D2).
//
// `-O2` ускоряет рендер, а звук оставляет прежним до бита; пропажа флага не видна ничем, кроме времени. `-B` обязателен
// вместе с ним: FPC не пересобирает готовые .ppu при смене `-O` и молча собирает смешанный бинарь (замер 2026-12-27).
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

const CLI = join(import.meta.dir, "..", "cli")
const flags = readFileSync(join(CLI, "fpc-x64.cfg"), "utf8")
  .split(/\r?\n/u)
  .map((line) => line.trim())
  .filter((line) => line !== "" && !line.startsWith("#"))

describe("сборка Gnaural.exe", () => {
  test("cli/fpc-x64.cfg: ровно один уровень оптимизации, -O2", () => {
    expect(flags.filter((flag) => /^-O/u.test(flag))).toEqual(["-O2"])
  })

  test("cli/fpc-x64.cfg: -B — юниты собираются заново", () => {
    expect(flags).toContain("-B")
  })

  test("build_x64.bat собирает с этим конфигом и своих флагов оптимизации не добавляет", () => {
    const bat = readFileSync(join(CLI, "build_x64.bat"), "utf8")
    expect(bat).toContain("-n @fpc-x64.cfg Gnaural.pas")
    expect(bat).not.toMatch(/\s-O\d/u)
  })
})
