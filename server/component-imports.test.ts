// ЗАМОК GCY3.6 (план gnauralcity, L1; GCY-D1, GCY-D14): СЕРВЕР КОМПОНЕНТА НЕ ИМПОРТИРУЕТ ХОСТЫ.
//
// GnauralCore — компонент, который монтируют разные продукты (MindWave, Gnauralcity, будущие). С GCY3.6
// в нём живёт серверный модуль, который хост монтирует (`createGnauralServerModule`); обратной связи —
// модуль → хост — быть не может: иначе компонент тянул бы с собой код одного продукта, и второй хост
// без него не поднялся бы. Разрешены только направления «хосты → модули → HostKitCore» (GCY-D1);
// из соседей компоненту доступны HostKitCore (каркас) и SharedPasCore (общее).
//
// Две проверки, потому что каждая слепа к своему:
//   * граф ИСПОЛНЕНИЯ от точки входа `index.ts` (`HostKitCore/server/import-graph.ts` — тот же разбор,
//     что у наблюдателя dev-watch): что реально загрузится в процесс хоста вместе с компонентом;
//   * текст спецификаторов во ВСЕХ нетестовых `.ts` папки: граф не видит импортов только типов и
//     файлов, до которых точка входа не дотягивается, а связь через тип — та же связь.
// Тесты (`*.test.ts`) исключены: замки компонента законно читают чужие файлы как данные.
// Полный замок контракта (глубокие импорты из хостов, циклы модулей) — шаг GCY4.2.

import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve, sep } from "node:path"

import { scanImportGraph } from "../../HostKitCore/server/import-graph"

const SERVER_DIR = import.meta.dir
const WORKSPACE = resolve(SERVER_DIR, "..", "..")
/** Репозитории продуктов (хостов) и модулей-соседей, которых компонент не знает. */
const FORBIDDEN_REPOS = ["MindWaveCore", "BodyMonitorCore", "Gnauralcity"]

const key = (aPath: string): string => (process.platform === "win32" ? resolve(aPath).toLowerCase() : resolve(aPath))
const forbiddenRoots = FORBIDDEN_REPOS.map((aRepo) => key(join(WORKSPACE, aRepo)) + sep)
const isForbidden = (aPath: string): boolean => forbiddenRoots.some((aRoot) => key(aPath).startsWith(aRoot))

/** Все спецификаторы `from "…"`, `import "…"`, `import("…")` и `require("…")` в тексте файла (с `import type`). */
const specifiersOf = (aSource: string): string[] => {
  const found: string[] = []
  const patterns = [
    /\bfrom\s+["']([^"']+)["']/gu,
    /\bimport\s+["']([^"']+)["']/gu,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/gu,
  ]
  for (const pattern of patterns) {
    for (const match of aSource.matchAll(pattern)) found.push(match[1]!)
  }
  return found
}

/** Все нетестовые .ts сервера, и в подпапках (`routes/`, GAF2.2). */
const productionFiles = (aDir = SERVER_DIR): string[] =>
  readdirSync(aDir, { withFileTypes: true }).flatMap((aEntry) => {
    if (aEntry.isDirectory()) return aEntry.name === "node_modules" ? [] : productionFiles(join(aDir, aEntry.name))
    return aEntry.name.endsWith(".ts") && !aEntry.name.endsWith(".test.ts") ? [join(aDir, aEntry.name)] : []
  })

describe("L1: сервер компонента не импортирует хосты (GCY-D1, GCY-D14)", () => {
  test("граф исполнения от index.ts не заходит в репозитории хостов", () => {
    const graph = scanImportGraph(join(SERVER_DIR, "index.ts"))
    // Сам граф не пуст и дотягивается до модуля — иначе проверка была бы зелёной по пустоте.
    expect(graph.map((aPath) => key(aPath))).toContain(key(join(SERVER_DIR, "server-module.ts")))
    expect(graph.map((aPath) => key(aPath))).toContain(key(join(SERVER_DIR, "server-routes.ts")))
    expect(graph.filter(isForbidden)).toEqual([])
  })

  test("ни один нетестовый .ts папки не называет файл хоста даже импортом типа", () => {
    const offenders: string[] = []
    const files = productionFiles()
    expect(files.length).toBeGreaterThan(20)
    expect(files).toContain(join(SERVER_DIR, "routes", "route-kit.ts"))
    for (const file of files) {
      for (const specifier of specifiersOf(readFileSync(file, "utf8"))) {
        if (!specifier.startsWith(".")) continue
        if (isForbidden(resolve(dirname(file), specifier))) offenders.push(`${file.slice(SERVER_DIR.length + 1)} → ${specifier}`)
      }
    }
    expect(offenders).toEqual([])
  })
})
