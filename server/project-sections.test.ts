// gnauralcity GCY4.4 (решение владельца 2026-10-16, «Префикс хоста + вход») — замок реестра секций
// проекта компонента (`ui/project-sections.ts`).
//
// Что запирается и почему. Секция проекта — данные владельца в `project.scp.json`, по имени. Имя, которое
// код пишет, но которого нет в реестре, — та самая беда, от которой реестр и заведён: другая подсистема
// (или хост) возьмёт то же имя и молча затрёт чужое; ни исключения, ни красного. До GCY4.4 так и было —
// пять секций компонента писались годами, а в таблицу руководства не попали. Поэтому:
//   а) каждое имя, которое код компонента (ui/ и server/, без тестов, без комментариев) читает или пишет,
//      есть в реестре, и каждое имя реестра код читает или пишет (мёртвое — красное); форма вызова,
//      имя в которой замок не может прочесть (вычисленное, переданное переменной), — красная вне
//      «проводки» (самого API секций, которому имя передал вызывающий);
//   б) ни в одном имени реестра нет '-': дефис — за префиксом хоста (`mindwave-…`, `gnauralcity-…`,
//      тот же, что у ключей вида, GCY4.3), — и настоящее хранилище принимает и имена реестра, и имена
//      хоста (иначе правило владельца было бы неисполнимо).
// Где вызов «называет секцию» — SINKS ниже: функции API секций с параметром имени. Их сигнатуры
// сверяются с определениями (параметр сдвинулся — красное), а новая функция с параметром имени в тех
// же файлах, не вписанная в SINKS, — тоже красное: замок не должен молча пропустить новую форму.
// Сам проверщик — чистая функция над текстами; его красное доказывают подложенные случаи ниже (они
// остаются в наборе: проверка, которая не умеет краснеть, проходит сама собой).
import { afterEach, describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, posix, relative } from "node:path"

import { COMPONENT_SECTION_NAME, PROJECT_SECTION_NAMES } from "../ui/project-sections"
import { createProjectStore, isProjectStoreError } from "./project-store"

// ---- модель кода ------------------------------------------------------------------------------------

/** Файл компонента: путь от корня GnauralCore (`ui/…`, `server/…`) и код без комментариев и типов. */
interface SourceFile {
  readonly rel: string
  readonly code: string
}

const COMPONENT_DIR = join(import.meta.dir, "..")
const transpiler = new Bun.Transpiler({ loader: "ts" })

/** Код без комментариев и типов; у .vue — все блоки <script> подряд. */
function codeOf(aRel: string, aText: string): string {
  if (!aRel.endsWith(".vue")) return transpiler.transformSync(aText)
  return [...aText.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => transpiler.transformSync(m[1] ?? "")).join("\n")
}

/** Продакшен-код компонента: ui/ и server/, .ts без тестов и деклараций, .vue; node_modules мимо. */
function componentFiles(): SourceFile[] {
  const out: SourceFile[] = []
  const walk = (aDir: string): void => {
    for (const entry of readdirSync(aDir)) {
      if (entry === "node_modules" || entry.startsWith(".")) continue
      const path = join(aDir, entry)
      if (statSync(path).isDirectory()) walk(path)
      else if ((path.endsWith(".ts") && !path.endsWith(".test.ts") && !path.endsWith(".d.ts")) || path.endsWith(".vue")) {
        const rel = relative(COMPONENT_DIR, path).replaceAll("\\", "/")
        out.push({ rel, code: codeOf(rel, readFileSync(path, "utf8")) })
      }
    }
  }
  walk(join(COMPONENT_DIR, "ui"))
  walk(join(COMPONENT_DIR, "server"))
  return out.sort((a, b) => a.rel.localeCompare(b.rel))
}

// ---- где вызов называет секцию ------------------------------------------------------------------------

interface SinkSpec {
  /** Вызовы в этом дереве (у ui и server свои `putSection`). */
  readonly tree: "ui" | "server"
  /** Файл определения: по нему сверяется параметр и ищутся новые формы. */
  readonly definedIn: string
  readonly fn: string
  /** Параметр, несущий имя секции; его позиция берётся из определения. */
  readonly param: string
  /** Форма-объект: имя — это свойство `key` переданного объекта. */
  readonly key?: string
}

const SINKS: readonly SinkSpec[] = [
  // Клиентское API секций (то, что AGENTS.md велит звать подсистемам) и его внутренности.
  { tree: "ui", definedIn: "ui/composables/use-project.ts", fn: "readProjectSection", param: "name" },
  { tree: "ui", definedIn: "ui/composables/use-project.ts", fn: "writeProjectSection", param: "name" },
  { tree: "ui", definedIn: "ui/composables/use-project.ts", fn: "readProjectSectionFor", param: "name" },
  { tree: "ui", definedIn: "ui/composables/use-project.ts", fn: "writeProjectSectionFor", param: "name" },
  { tree: "ui", definedIn: "ui/composables/use-project.ts", fn: "writeProjectSectionNowFor", param: "name" },
  { tree: "ui", definedIn: "ui/composables/use-project.ts", fn: "updateProjectSectionNowFor", param: "name" },
  { tree: "ui", definedIn: "ui/composables/use-project.ts", fn: "followProjectSection", param: "name" },
  { tree: "ui", definedIn: "ui/composables/use-project.ts", fn: "readSectionOf", param: "aName" },
  { tree: "ui", definedIn: "ui/composables/use-project.ts", fn: "fetchSectionValue", param: "aName" },
  { tree: "ui", definedIn: "ui/composables/use-project.ts", fn: "sectionKey", param: "aName" },
  { tree: "ui", definedIn: "ui/composables/use-project.ts", fn: "sectionTargetOf", param: "aName" },
  // Окно спектрограммы файла: имя секции — свойство опций.
  { tree: "ui", definedIn: "ui/composables/use-project-view-state.ts", fn: "bindProjectViewState", param: "options", key: "sectionName" },
  // Настройки дорожек (GAF3.1): имя секции — свойство описания настройки.
  { tree: "ui", definedIn: "ui/composables/lane-settings-store.ts", fn: "storedSetting", param: "aSpec", key: "section" },
  { tree: "ui", definedIn: "ui/composables/lane-settings-store.ts", fn: "laneMap", param: "aSpec", key: "section" },
  // HTTP-клиент `/api/projects/section`.
  { tree: "ui", definedIn: "ui/project-api.ts", fn: "fetchSection", param: "name" },
  { tree: "ui", definedIn: "ui/project-api.ts", fn: "putSection", param: "request", key: "name" },
  // Хранилище сервера (его зовут рендер — `voiceState` — и HTTP-зеркало).
  { tree: "server", definedIn: "server/project-store.ts", fn: "getSection", param: "aSectionName" },
  { tree: "server", definedIn: "server/project-store.ts", fn: "putSection", param: "aSectionName" },
  { tree: "server", definedIn: "server/project-store.ts", fn: "assertValidSectionName", param: "aSectionName" },
]

/** Параметры, которыми в файлах определений называется имя секции: функция с таким параметром — форма API. */
const SECTION_PARAMS: Readonly<Record<string, readonly string[]>> = {
  "ui/composables/use-project.ts": ["name", "aName"],
  "ui/project-api.ts": ["name"],
  "server/project-store.ts": ["aSectionName"],
}

/**
 * «Проводка»: файлы, где имя приходит параметром от вызывающего, и прочесть его нельзя по устройству.
 * Нерасшифрованное имя у вызова допустимо только здесь (литерал и тут считается — и сверяется).
 */
const PLUMBING: Readonly<Record<string, string>> = {
  "ui/composables/use-project.ts": "клиентское API секций: имя — вызывающего",
  "ui/composables/use-project-view-state.ts": "bindProjectViewState: имя — из опций вызывающего",
  "ui/composables/lane-settings-store.ts": "storedSetting: имя — из описания настройки (его читают SINKS)",
  "server/project-store.ts": "хранилище: проверяет имя, которое ему дали",
  "server/routes/projects.ts": "HTTP-зеркало /api/projects/section: имя — из запроса",
}

/** Единственный файл ui, который называет ручку секций (прочие ходят через него). */
const SECTION_ENDPOINT_CLIENT = "ui/project-api.ts"
const SECTION_ENDPOINT = /["'`]\/api\/projects\/section(?![\w/-])/

// ---- разбор -----------------------------------------------------------------------------------------

/** Аргументы вызова, чья открывающая скобка стоит на `aOpen`: текст каждого (верхний уровень) и конец. */
function argumentsAt(aCode: string, aOpen: number): { readonly args: string[]; readonly end: number } {
  const args: string[] = []
  let depth = 0
  let start = aOpen + 1
  let i = aOpen
  for (; i < aCode.length; i++) {
    const c = aCode[i]
    if (c === '"' || c === "'" || c === "`") {
      // Строка: до своей кавычки, мимо экранированных; у шаблона `${…}` — вложенный код, вложенных
      // шаблонов в аргументах API секций нет.
      for (i++; i < aCode.length && aCode[i] !== c; i++) if (aCode[i] === "\\") i++
      continue
    }
    if (c === "(" || c === "[" || c === "{") depth++
    else if (c === ")" || c === "]" || c === "}") {
      depth--
      if (depth === 0) {
        if (aCode.slice(start, i).trim() !== "" || args.length > 0) args.push(aCode.slice(start, i).trim())
        return { args, end: i }
      }
    } else if (c === "," && depth === 1) {
      args.push(aCode.slice(start, i).trim())
      start = i + 1
    }
  }
  return { args, end: i }
}

/** Имена параметров определения (`a`, `b = 1`, `...c` → a, b, c). */
const paramNames = (aArgs: readonly string[]): string[] => aArgs.map((a) => (/^(?:\.\.\.)?([A-Za-z_$][\w$]*)/.exec(a)?.[1] ?? ""))

const JS_KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "with", "do", "else", "new", "typeof", "await", "yield"])

interface Definition {
  readonly fn: string
  readonly params: string[]
}

/** Определения функций файла: `function f(…)`, `const f = (…) =>`, метод `f(…) {` с начала строки. */
function definitionsOf(aCode: string): Definition[] {
  const out: Definition[] = []
  const add = (aFn: string, aOpen: number, aMustFollow: RegExp): void => {
    const { args, end } = argumentsAt(aCode, aOpen)
    if (aMustFollow.test(aCode.slice(end + 1, end + 40))) out.push({ fn: aFn, params: paramNames(args) })
  }
  for (const m of aCode.matchAll(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g)) add(m[1] ?? "", m.index + m[0].length - 1, /^\s*\{/)
  for (const m of aCode.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g)) add(m[1] ?? "", m.index + m[0].length - 1, /^\s*=>/)
  for (const m of aCode.matchAll(/^[ \t]*(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\(/gm)) {
    if (!JS_KEYWORDS.has(m[1] ?? "")) add(m[1] ?? "", m.index + m[0].length - 1, /^\s*\{/)
  }
  return out
}

/** Строковая константа `const ID = "…"` файла (с `export` или без); null — нет такой. */
function localConstant(aCode: string, aId: string): string | null {
  const m = new RegExp(`\\bconst\\s+${aId}\\s*=\\s*(["'\`])([^"'\`\\\\$]*)\\1\\s*[;,\\n]`).exec(aCode)
  return m === null ? null : (m[2] ?? null)
}

/** Значение выражения-имени: строка, локальная или импортированная строковая константа; иначе null. */
function resolveName(aExpr: string, aFile: SourceFile, aByRel: ReadonlyMap<string, SourceFile>): string | null {
  const literal = /^(["'`])([^"'`\\$]*)\1$/.exec(aExpr)
  if (literal !== null) return literal[2] ?? null
  if (!/^[A-Za-z_$][\w$]*$/.test(aExpr)) return null
  const local = localConstant(aFile.code, aExpr)
  if (local !== null) return local
  for (const m of aFile.code.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
    const spec = (m[1] ?? "").split(",").map((s) => s.trim()).find((s) => s === aExpr || s.endsWith(` as ${aExpr}`))
    if (spec === undefined || !(m[2] ?? "").startsWith(".")) continue
    const original = spec.split(/\s+as\s+/)[0] ?? aExpr
    const base = posix.join(posix.dirname(aFile.rel), m[2] ?? "")
    const target = aByRel.get(`${base}.ts`) ?? aByRel.get(base) ?? aByRel.get(`${base}/index.ts`)
    if (target !== undefined) return localConstant(target.code, original)
  }
  return null
}

/** Свойство `aKey` объекта-литерала (`{ key: expr }` или сокращённое `{ key }`); null — не объект или нет свойства. */
function objectProperty(aExpr: string, aKey: string): string | null {
  if (!aExpr.startsWith("{")) return null
  const { args } = argumentsAt(aExpr, 0)
  for (const prop of args) {
    if (prop === aKey) return aKey
    const m = new RegExp(`^${aKey}\\s*:\\s*([\\s\\S]+)$`).exec(prop)
    if (m !== null) return (m[1] ?? "").trim()
  }
  return null
}

interface SectionScan {
  /** Имя → где его читают или пишут (`файл: функция`). */
  readonly uses: ReadonlyMap<string, readonly string[]>
  /** Сколько вызовов с именем от вызывающего в каждом файле «проводки». */
  readonly passthrough: ReadonlyMap<string, number>
  readonly problems: readonly string[]
}

/** Проверщик: тексты файлов и реестр → нарушения. Чистая функция — подложенные случаи ниже идут через неё же. */
function scanSections(aFiles: readonly SourceFile[], aRegistry: readonly string[]): SectionScan {
  const problems: string[] = []
  const byRel = new Map(aFiles.map((f) => [f.rel, f]))
  const uses = new Map<string, string[]>()
  const passthrough = new Map<string, number>()

  // 1. Сигнатуры: параметр имени на месте, и других форм API в файлах определений нет.
  const indexOf = new Map<SinkSpec, number>()
  for (const sink of SINKS) {
    const file = byRel.get(sink.definedIn)
    const def = file === undefined ? undefined : definitionsOf(file.code).find((d) => d.fn === sink.fn && d.params.includes(sink.param))
    if (def === undefined) problems.push(`SINKS: ${sink.definedIn} не определяет ${sink.fn}(… ${sink.param} …) — сигнатура API секций сменилась, поправьте SINKS`)
    else indexOf.set(sink, def.params.indexOf(sink.param))
  }
  for (const [rel, params] of Object.entries(SECTION_PARAMS)) {
    for (const def of definitionsOf(byRel.get(rel)?.code ?? "")) {
      const param = def.params.find((p) => params.includes(p))
      if (param !== undefined && !SINKS.some((s) => s.definedIn === rel && s.fn === def.fn)) {
        problems.push(`${rel}: ${def.fn}(… ${param} …) — новая форма API секций; впишите её в SINKS, иначе её имена мимо реестра`)
      }
    }
  }

  // 2. Вызовы: каждое имя — прочесть и сверить.
  for (const file of aFiles) {
    const tree = file.rel.startsWith("server/") ? "server" : "ui"
    for (const sink of SINKS) {
      const index = indexOf.get(sink)
      if (sink.tree !== tree || index === undefined) continue
      for (const m of file.code.matchAll(new RegExp(`(?<![\\w$])${sink.fn}\\s*\\(`, "g"))) {
        const open = m.index + m[0].length - 1
        const { args, end } = argumentsAt(file.code, open)
        const before = file.code.slice(Math.max(0, m.index - 40), m.index)
        const lineStart = /(?:^|\n)[ \t]*(?:static\s+)?(?:async\s+)?$/.test(before)
        if (/\bfunction\s*\*?\s*$/.test(before)) continue // определение
        if (lineStart && /^\s*\{/.test(file.code.slice(end + 1, end + 40))) continue // метод
        const arg = args[index] ?? ""
        const expr = sink.key === undefined ? arg : objectProperty(arg, sink.key)
        const name = expr === null ? null : resolveName(expr, file, byRel)
        if (name !== null) {
          const where = uses.get(name) ?? []
          where.push(`${file.rel}: ${sink.fn}`)
          uses.set(name, where)
          if (!aRegistry.includes(name)) {
            problems.push(`${file.rel}: ${sink.fn} — секция "${name}" вне реестра (ui/project-sections.ts); впишите её туда и в таблицу project-store-api.md`)
          }
        } else if (file.rel in PLUMBING) {
          passthrough.set(file.rel, (passthrough.get(file.rel) ?? 0) + 1)
        } else {
          problems.push(`${file.rel}: ${sink.fn}(…${expr ?? arg}…) — имя секции не прочесть (не литерал и не строковая константа); форма не распознана`)
        }
      }
    }
    if (tree === "ui" && file.rel !== SECTION_ENDPOINT_CLIENT && SECTION_ENDPOINT.test(file.code)) {
      problems.push(`${file.rel}: называет /api/projects/section мимо ${SECTION_ENDPOINT_CLIENT} — секции ходят только через API секций`)
    }
  }
  if (!SECTION_ENDPOINT.test(byRel.get(SECTION_ENDPOINT_CLIENT)?.code ?? "")) {
    problems.push(`${SECTION_ENDPOINT_CLIENT} не называет /api/projects/section — проверка ручки устарела`)
  }

  // 3. Реестр: каждое имя кто-то читает или пишет; «проводка» — та, что есть.
  for (const name of aRegistry) {
    if (!uses.has(name)) problems.push(`реестр: "${name}" никто не читает и не пишет — мёртвое имя (ui/project-sections.ts)`)
  }
  for (const rel of Object.keys(PLUMBING)) {
    if (!passthrough.has(rel)) problems.push(`PLUMBING: ${rel} не передаёт имени от вызывающего — устаревшая запись`)
  }
  return { uses, passthrough, problems }
}

/** Правило владельца для имён компонента: дефис — за префиксом хоста; форма — lowerCamelCase. */
function registryNameProblems(aNames: readonly string[]): string[] {
  const problems: string[] = []
  for (const name of aNames) {
    if (name.includes("-")) problems.push(`реестр: "${name}" содержит '-' — дефис зарезервирован за префиксом хоста (решение владельца 2026-10-16)`)
    else if (!COMPONENT_SECTION_NAME.test(name)) problems.push(`реестр: "${name}" — не lowerCamelCase`)
  }
  if (new Set(aNames).size !== aNames.length) problems.push("реестр: имя повторяется")
  return problems
}

// ---- замок -----------------------------------------------------------------------------------------

const files = componentFiles()
const realScan = scanSections(files, PROJECT_SECTION_NAMES)

describe("а) имена секций в коде компонента ⇔ реестр", () => {
  test("каждое прочитанное или записанное имя — в реестре, каждое имя реестра — в коде, форм вне разбора нет", () => {
    // Предпосылки: обход видит код компонента, и вызовы найдены (пустой обход прошёл бы сам собой).
    expect(files.length).toBeGreaterThan(150)
    expect(files.some((f) => f.rel.endsWith(".vue"))).toBe(true)
    expect(realScan.problems).toEqual([])
    expect([...realScan.uses.keys()].sort()).toEqual([...PROJECT_SECTION_NAMES].sort())
    // Сервер — тоже код компонента: рендер читает `voiceState` (server-module.ts).
    expect(realScan.uses.get("voiceState")).toContain("server/server-module.ts: getSection")
    // Форма-объект прочитана: имя окна спектрограммы — свойство `sectionName` опций bindProjectViewState.
    expect(realScan.uses.get("viewTracks")).toContain("ui/components/TracksPanel.vue: bindProjectViewState")
    // GAF3.1: и имена настроек дорожек — свойство `section` описания настройки.
    expect(realScan.uses.get("laneSpectrum")).toContain("ui/composables/lane-settings-store.ts: laneMap")
    expect(realScan.uses.get("mixExcluded")).toContain("ui/composables/lane-settings-store.ts: storedSetting")
    // ET-D18: секции окна AudioPage больше нет — ни в коде, ни в реестре.
    expect(realScan.uses.has("viewAudio")).toBe(false)
  })
})

describe("б) имена компонента без дефиса; хранилище принимает и их, и имена хоста", () => {
  test("ни одно имя реестра не содержит '-', все — lowerCamelCase, без повторов", () => {
    expect(registryNameProblems(PROJECT_SECTION_NAMES)).toEqual([])
  })

  const fixtureRoots: string[] = []
  afterEach(async () => {
    await Promise.all(fixtureRoots.splice(0).map((aRoot) => rm(aRoot, { recursive: true, force: true }).catch(() => undefined)))
  })

  test("настоящее хранилище: имена реестра и `<префикс хоста><имя>` пишутся и читаются; имя хоста не совпадает с формой компонента", async () => {
    const root = await mkdtemp(join(tmpdir(), "project-sections-root-"))
    const sourceDir = await mkdtemp(join(tmpdir(), "project-sections-src-"))
    fixtureRoots.push(root, sourceDir)
    const source = join(sourceDir, "sections.gnaural")
    await writeFile(source, "<gnaural/>")
    const store = createProjectStore({ resolveUserDataRoot: () => root })
    const info = await store.openProject(source)
    // Префиксы ключей вида двух хостов (GCY4.3, `configureHostKeys`): MindWave — ui/src/boot/panel-kit.ts,
    // Gnauralcity — ui/src/boot/host.ts.
    const hostNames = ["mindwave-", "gnauralcity-"].flatMap((aPrefix) => PROJECT_SECTION_NAMES.map((aName) => `${aPrefix}${aName}`))
    for (const name of [...PROJECT_SECTION_NAMES, ...hostNames]) {
      await store.putSection(info.id, name, { name })
      expect(await store.getSection(info.id, name)).toEqual({ name })
    }
    for (const name of hostNames) expect(COMPONENT_SECTION_NAME.test(name)).toBe(false)
    // Предпосылка: хранилище вообще умеет отказать (иначе «принимает» ничего не значит).
    const refused: unknown = await store.putSection(info.id, "bad name!", {}).then(() => null, (aError: unknown) => aError)
    expect(isProjectStoreError(refused) ? refused.status : null).toBe(400)
  })
})

// ---- красное на подложенном (red-before, остаётся в наборе) --------------------------------------------

/** Реальный код плюс подложенные файлы (подложенный путь заменяет реальный). */
const withPlanted = (aPlanted: readonly SourceFile[]): SourceFile[] => [
  ...files.filter((f) => !aPlanted.some((p) => p.rel === f.rel)),
  ...aPlanted.map((p) => ({ rel: p.rel, code: codeOf(p.rel, p.code) })),
]

describe("проверщик краснеет на подложенном", () => {
  test("секция в коде вне реестра — литералом, константой файла, импортированной константой, опцией окна, на сервере", () => {
    const scan = scanSections(
      withPlanted([
        { rel: "ui/composables/planted-a.ts", code: "import { writeProjectSectionFor } from './use-project'\nexport function a(p: string): void { writeProjectSectionFor(p, 'plantedLiteral', 1) }" },
        { rel: "ui/composables/planted-b.ts", code: "import { readProjectSectionFor } from './use-project'\nconst MY_SECTION = 'plantedConst'\nexport function b(p: string): void { void readProjectSectionFor<unknown>(p, MY_SECTION) }" },
        { rel: "ui/composables/planted-c.ts", code: "export const SHARED_SECTION = 'plantedImported'" },
        { rel: "ui/composables/planted-d.ts", code: "import { updateProjectSectionNowFor } from './use-project'\nimport { SHARED_SECTION } from './planted-c'\nexport function d(p: string): void { void updateProjectSectionNowFor(p, SHARED_SECTION, (s) => s) }" },
        { rel: "ui/pages/PlantedPage.vue", code: "<script setup lang=\"ts\">\nimport { bindProjectViewState } from '../composables/use-project-view-state'\nbindProjectViewState({ sectionName: 'viewPlanted', filePath: () => null, view, freqView })\n</script>" },
        { rel: "server/planted.ts", code: "export async function e(store: any, id: string) { return store.getSection(id, \"plantedServer\") }" },
      ]),
      PROJECT_SECTION_NAMES,
    )
    const outside = scan.problems.filter((p) => p.includes("вне реестра"))
    expect(outside).toEqual([
      `ui/composables/planted-a.ts: writeProjectSectionFor — секция "plantedLiteral" вне реестра (ui/project-sections.ts); впишите её туда и в таблицу project-store-api.md`,
      `ui/composables/planted-b.ts: readProjectSectionFor — секция "plantedConst" вне реестра (ui/project-sections.ts); впишите её туда и в таблицу project-store-api.md`,
      `ui/composables/planted-d.ts: updateProjectSectionNowFor — секция "plantedImported" вне реестра (ui/project-sections.ts); впишите её туда и в таблицу project-store-api.md`,
      `ui/pages/PlantedPage.vue: bindProjectViewState — секция "viewPlanted" вне реестра (ui/project-sections.ts); впишите её туда и в таблицу project-store-api.md`,
      `server/planted.ts: getSection — секция "plantedServer" вне реестра (ui/project-sections.ts); впишите её туда и в таблицу project-store-api.md`,
    ])
    expect(scan.problems.length).toBe(outside.length)
  })

  test("мёртвое имя реестра", () => {
    expect(scanSections(files, [...PROJECT_SECTION_NAMES, "plantedDead"]).problems).toEqual([
      `реестр: "plantedDead" никто не читает и не пишет — мёртвое имя (ui/project-sections.ts)`,
    ])
  })

  test("имя компонента с дефисом (и не lowerCamelCase)", () => {
    expect(registryNameProblems([...PROJECT_SECTION_NAMES, "lane-spectrum", "Waveform"])).toEqual([
      `реестр: "lane-spectrum" содержит '-' — дефис зарезервирован за префиксом хоста (решение владельца 2026-10-16)`,
      `реестр: "Waveform" — не lowerCamelCase`,
    ])
  })

  test("имя, которое не прочесть, ручка мимо API, новая форма API, сдвинутый параметр", () => {
    const useProject = files.find((f) => f.rel === "ui/composables/use-project.ts")
    expect(useProject).toBeDefined()
    const scan = scanSections(
      withPlanted([
        { rel: "ui/composables/planted-e.ts", code: "import { writeProjectSectionFor } from './use-project'\nexport function e(p: string, n: string): void { writeProjectSectionFor(p, `view${n}`, 1); writeProjectSectionFor(p, n, 2) }" },
        { rel: "ui/composables/planted-f.ts", code: "export const f = (id: string) => fetch(`/api/projects/section?id=${id}&name=x`)" },
        {
          rel: "ui/composables/use-project.ts",
          code: `${useProject?.code ?? ""}\nexport function readProjectSectionsAll(path, name) { return readSectionOf(path, name) }\n`,
        },
      ]),
      PROJECT_SECTION_NAMES,
    )
    expect(scan.problems).toEqual([
      "ui/composables/use-project.ts: readProjectSectionsAll(… name …) — новая форма API секций; впишите её в SINKS, иначе её имена мимо реестра",
      "ui/composables/planted-e.ts: writeProjectSectionFor(…`view${n}`…) — имя секции не прочесть (не литерал и не строковая константа); форма не распознана",
      "ui/composables/planted-e.ts: writeProjectSectionFor(…n…) — имя секции не прочесть (не литерал и не строковая константа); форма не распознана",
      "ui/composables/planted-f.ts: называет /api/projects/section мимо ui/project-api.ts — секции ходят только через API секций",
    ])
    const moved = scanSections(
      withPlanted([{ rel: "ui/project-api.ts", code: (files.find((f) => f.rel === "ui/project-api.ts")?.code ?? "").replace("fetchSection(id, name,", "fetchSection(id, sectionName,") }]),
      PROJECT_SECTION_NAMES,
    )
    expect(moved.problems).toContain("SINKS: ui/project-api.ts не определяет fetchSection(… name …) — сигнатура API секций сменилась, поправьте SINKS")
  })
})
