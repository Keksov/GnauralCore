// GCY3.4 (план gnauralcity, GCY-D24): хранилище настроек компонента — файл `<рантайм>/var/gnaural-settings.json`.
//
// Что здесь заперто: место и форма файла, атомарная запись (никаких огрызков рядом), раздельное
// обновление двух полей, переживание «перезапуска» (новый стор на том же каталоге) и — главное —
// ГРОМКИЙ отказ на битом или чужом файле вместо тихого «умолчания» (умолчание здесь = корень данных
// по умолчанию, то есть «пропавшие» проекты владельца), причём отказ не портит сам файл.
//
// Проверку формы умолчаний нового проекта хранилищу отдаёт хост (сегодня это `checkNewProjectDefaults`
// из `noname-template.ts` этого каталога — с GCY3.5 оно здесь; до того жило у хоста, а компонент хост не
// импортирует, GCY-D1/D14). Здесь вместо
// неё — минимальная функция того же контракта: предмет этого файла — что стор делает с её ответом.
// Настоящая проверка хоста идёт через этот же стор в замке переноса
// `MindWaveCore/server/gnaural-settings-migration.test.ts`.

import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { NewProjectDefaults } from "../ui/composables/noname-template"
import {
  DEFAULT_GNAURAL_SETTINGS,
  GNAURAL_SETTINGS_FILE_NAME,
  GNAURAL_SETTINGS_SCHEMA_VERSION,
  createGnauralSettingsStore,
  isGnauralSettingsError,
  readAnalysisMemoryLimits,
  type GnauralSettingsStore,
  type NewProjectDefaultsValidator,
} from "./gnaural-settings"

const DEFAULTS: NewProjectDefaults = {
  durationSec: 7,
  baseFreq: 210,
  beatFreq: 6,
  volL: 0.25,
  volR: 0.75,
  voiceTypeIndex: 0,
}

const NUMBER_FIELDS = ["durationSec", "baseFreq", "beatFreq", "volL", "volR", "voiceTypeIndex"] as const

/** Тот же контракт, что у хоста: шесть конечных чисел, длительность > 0; лишние поля отбрасываются. */
const testValidator: NewProjectDefaultsValidator = (aValue) => {
  if (aValue === null || typeof aValue !== "object" || Array.isArray(aValue)) {
    return { ok: false, message: "new-project defaults: an object is required" }
  }
  const record = aValue as Record<string, unknown>
  for (const field of NUMBER_FIELDS) {
    if (typeof record[field] !== "number" || !Number.isFinite(record[field])) {
      return { ok: false, message: `new-project defaults: ${field} must be a finite number` }
    }
  }
  if ((record.durationSec as number) <= 0) {
    return { ok: false, message: "new-project defaults: durationSec must be greater than 0" }
  }
  const defaults: NewProjectDefaults = {
    durationSec: record.durationSec as number,
    baseFreq: record.baseFreq as number,
    beatFreq: record.beatFreq as number,
    volL: record.volL as number,
    volR: record.volR as number,
    voiceTypeIndex: record.voiceTypeIndex as number,
  }
  return { ok: true, defaults }
}

const workRoot = mkdtempSync(join(tmpdir(), "gcy34-gnaural-settings-"))
afterAll(() => {
  try {
    rmSync(workRoot, { recursive: true, force: true })
  } catch {
    // временный каталог переживёт набор — не повод красить его
  }
})

let seq = 0
const nextRuntimeDir = (): string => {
  seq += 1
  const dir = join(workRoot, `runtime-${seq}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

const openStore = (aRuntimeDir: string): GnauralSettingsStore =>
  createGnauralSettingsStore({ runtimeDir: aRuntimeDir, checkNewProjectDefaults: testValidator })

const settingsPath = (aRuntimeDir: string): string => join(aRuntimeDir, "var", GNAURAL_SETTINGS_FILE_NAME)

/** Положить в файл настроек произвольный текст — так, как его оставил бы другой процесс или руки. */
const plantFile = (aRuntimeDir: string, aText: string): string => {
  const path = settingsPath(aRuntimeDir)
  mkdirSync(join(aRuntimeDir, "var"), { recursive: true })
  writeFileSync(path, aText)
  return path
}

const validFileText = (aUserDataRoot: string, aDefaults: NewProjectDefaults | null): string =>
  `${JSON.stringify({ schemaVersion: GNAURAL_SETTINGS_SCHEMA_VERSION, userDataRoot: aUserDataRoot, newProjectDefaults: aDefaults }, null, 2)}\n`

/** Ожидать громкий отказ: ошибка хранилища, в сообщении путь файла и причина. */
const expectRefusal = (aAction: () => unknown, aFilePath: string, aReason: RegExp): void => {
  let caught: unknown = null
  try {
    aAction()
  } catch (error) {
    caught = error
  }
  expect(caught).not.toBeNull()
  expect(isGnauralSettingsError(caught)).toBe(true)
  const message = (caught as Error).message
  expect(message).toContain(aFilePath)
  expect(message).toMatch(aReason)
}

describe("GCY3.4 (GCY-D24): файл настроек компонента — место, форма, запись", () => {
  test("файла нет: умолчания (\"\" и null), и чтение файла не создаёт", () => {
    const runtimeDir = nextRuntimeDir()
    const store = openStore(runtimeDir)
    expect(store.filePath).toBe(settingsPath(runtimeDir))
    expect(store.exists()).toBe(false)
    expect(store.read()).toEqual(DEFAULT_GNAURAL_SETTINGS)
    expect(store.getProjectSettings()).toEqual({ userDataRoot: "" })
    expect(store.getNewProjectDefaults()).toBeNull()
    expect(existsSync(store.filePath)).toBe(false)
  })

  test("запись кладёт ровно JSON со схемой в <рантайм>/var и ничего рядом", () => {
    const runtimeDir = nextRuntimeDir()
    const store = openStore(runtimeDir)
    const written = store.write({ userDataRoot: "D:\\Owner Data\\KK", newProjectDefaults: DEFAULTS })

    expect(written).toEqual({ userDataRoot: "D:\\Owner Data\\KK", newProjectDefaults: DEFAULTS })
    expect(store.exists()).toBe(true)
    expect(JSON.parse(readFileSync(settingsPath(runtimeDir), "utf8"))).toEqual({
      schemaVersion: 1,
      userDataRoot: "D:\\Owner Data\\KK",
      newProjectDefaults: DEFAULTS,
    })
    // Атомарная запись не оставляет временного файла.
    expect(readdirSync(join(runtimeDir, "var"))).toEqual([GNAURAL_SETTINGS_FILE_NAME])
  })

  test("значения переживают новый стор на том же каталоге (перезапуск процесса)", () => {
    const runtimeDir = nextRuntimeDir()
    openStore(runtimeDir).write({ userDataRoot: "E:\\Data", newProjectDefaults: DEFAULTS })
    const reopened = openStore(runtimeDir)
    expect(reopened.getProjectSettings()).toEqual({ userDataRoot: "E:\\Data" })
    expect(reopened.getNewProjectDefaults()).toEqual(DEFAULTS)
  })

  test("смена корня не трогает умолчания, смена умолчаний не трогает корень; корень обрезается", () => {
    const runtimeDir = nextRuntimeDir()
    const store = openStore(runtimeDir)
    expect(store.updateNewProjectDefaults(DEFAULTS)).toEqual(DEFAULTS)
    expect(store.updateUserDataRoot("  F:\\Root  ")).toEqual({ userDataRoot: "F:\\Root" })
    expect(store.read()).toEqual({ userDataRoot: "F:\\Root", newProjectDefaults: DEFAULTS })

    const other: NewProjectDefaults = { ...DEFAULTS, baseFreq: 137 }
    expect(store.updateNewProjectDefaults(other)).toEqual(other)
    expect(store.read()).toEqual({ userDataRoot: "F:\\Root", newProjectDefaults: other })

    expect(store.updateUserDataRoot("")).toEqual({ userDataRoot: "" })
    expect(store.read()).toEqual({ userDataRoot: "", newProjectDefaults: other })
  })

  test("негодные умолчания не записываются вовсе — файл прежний", () => {
    const runtimeDir = nextRuntimeDir()
    const store = openStore(runtimeDir)
    store.write({ userDataRoot: "G:\\Keep", newProjectDefaults: DEFAULTS })
    const before = readFileSync(store.filePath, "utf8")

    expectRefusal(
      () => store.updateNewProjectDefaults({ ...DEFAULTS, durationSec: 0 }),
      store.filePath,
      /durationSec must be greater than 0/,
    )
    expect(readFileSync(store.filePath, "utf8")).toBe(before)
  })

  test("BOM от правки Блокнотом — не порча", () => {
    const runtimeDir = nextRuntimeDir()
    plantFile(runtimeDir, `\uFEFF${validFileText("H:\\Bom", null)}`)
    expect(openStore(runtimeDir).read()).toEqual({ userDataRoot: "H:\\Bom", newProjectDefaults: null })
  })
})

describe("GCY3.4: битый или чужой файл — громкий отказ, а не тихое умолчание", () => {
  const cases: ReadonlyArray<{ readonly name: string; readonly text: string; readonly reason: RegExp }> = [
    { name: "пустой файл", text: "", reason: /is not valid JSON/ },
    { name: "обрезанный JSON", text: '{"schemaVersion": 1, "userDataRoot": "D:\\\\Da', reason: /is not valid JSON/ },
    { name: "не объект", text: "[1, 2, 3]", reason: /is not a JSON object/ },
    { name: "без версии схемы (чужой файл)", text: JSON.stringify({ userDataRoot: "D:\\Data", newProjectDefaults: null }), reason: /schemaVersion undefined/ },
    { name: "другая версия схемы", text: JSON.stringify({ schemaVersion: 2, userDataRoot: "", newProjectDefaults: null }), reason: /schemaVersion 2; this build reads 1/ },
    { name: "лишнее поле", text: JSON.stringify({ schemaVersion: 1, userDataRoot: "", newProjectDefaults: null, retentionDays: 30 }), reason: /unknown field\(s\): retentionDays/ },
    { name: "корень не строка", text: JSON.stringify({ schemaVersion: 1, userDataRoot: 5, newProjectDefaults: null }), reason: /no string userDataRoot/ },
    { name: "нет поля умолчаний", text: JSON.stringify({ schemaVersion: 1, userDataRoot: "" }), reason: /has no newProjectDefaults/ },
    { name: "негодные умолчания", text: JSON.stringify({ schemaVersion: 1, userDataRoot: "", newProjectDefaults: { durationSec: 60 } }), reason: /invalid newProjectDefaults \(new-project defaults: baseFreq/ },
  ]

  for (const aCase of cases) {
    test(`${aCase.name}: чтение и обе записи отказывают, файл не тронут`, () => {
      const runtimeDir = nextRuntimeDir()
      const path = plantFile(runtimeDir, aCase.text)
      const store = openStore(runtimeDir)

      expect(store.exists()).toBe(true)
      expectRefusal(() => store.read(), path, aCase.reason)
      expectRefusal(() => store.getProjectSettings(), path, aCase.reason)
      expectRefusal(() => store.getNewProjectDefaults(), path, aCase.reason)
      // Запись поверх битого файла — тоже отказ: иначе правка одного поля молча «починила» бы
      // второе умолчанием.
      expectRefusal(() => store.updateUserDataRoot("D:\\New"), path, aCase.reason)
      expectRefusal(() => store.updateNewProjectDefaults(DEFAULTS), path, aCase.reason)
      expect(readFileSync(path, "utf8")).toBe(aCase.text)
    })
  }

  // Под unix замену файла запрещает папка, а не он сам.
  test.if(process.platform === "win32")("файл «только для чтения»: запись отказывает своими словами (500 — 403 у ручки занят забором), файл прежний", () => {
    const runtimeDir = nextRuntimeDir()
    const path = plantFile(runtimeDir, validFileText("I:\\Ro", null))
    chmodSync(path, 0o444)
    try {
      const store = openStore(runtimeDir)
      let caught: unknown = null
      try {
        store.updateUserDataRoot("I:\\Other")
      } catch (error) {
        caught = error
      }
      expect(isGnauralSettingsError(caught)).toBe(true)
      expect((caught as { status: number }).status).toBe(500)
      expect((caught as Error).message).toMatch(/is read-only/)
      expect(store.read()).toEqual({ userDataRoot: "I:\\Ro", newProjectDefaults: null })
      expect(readdirSync(join(runtimeDir, "var"))).toEqual([GNAURAL_SETTINGS_FILE_NAME])
    } finally {
      chmodSync(path, 0o666)
    }
  })
})

// analysis-memory AMS1.2 (F-0131, AMS-D2, AMS-D4): настройка памяти анализов спектра в том же файле.
describe("AMS1.2: поле analysisMemory — необязательное, мягкое при чтении, строгое при записи", () => {
  const MEMORY_DEFAULT = { keepClosedShown: false, budgetGb: 3 }

  test("файла нет и файл без поля (все файлы до AMS1.2): умолчания — выключено, 3 ГБ; пределы сессии — 3e9 байт", () => {
    const empty = openStore(nextRuntimeDir())
    expect(empty.getAnalysisMemory()).toEqual(MEMORY_DEFAULT)
    expect(readAnalysisMemoryLimits(empty)).toEqual({ keepClosedShown: false, budgetBytes: 3_000_000_000 })

    const runtimeDir = nextRuntimeDir()
    plantFile(runtimeDir, validFileText("J:\Old", DEFAULTS))
    const old = openStore(runtimeDir)
    expect(old.read()).toEqual({ userDataRoot: "J:\Old", newProjectDefaults: DEFAULTS })
    expect(old.getAnalysisMemory()).toEqual(MEMORY_DEFAULT)
  })

  test("запись поля не трогает корень и умолчания; смена корня и умолчаний не теряет поле; переживает новый стор", () => {
    const runtimeDir = nextRuntimeDir()
    const store = openStore(runtimeDir)
    store.write({ userDataRoot: "K:\Root", newProjectDefaults: DEFAULTS })
    expect(store.updateAnalysisMemory({ keepClosedShown: true, budgetGb: 10 })).toEqual({ keepClosedShown: true, budgetGb: 10 })
    expect(JSON.parse(readFileSync(settingsPath(runtimeDir), "utf8"))).toEqual({
      schemaVersion: 1,
      userDataRoot: "K:\Root",
      newProjectDefaults: DEFAULTS,
      analysisMemory: { keepClosedShown: true, budgetGb: 10 },
    })
    store.updateUserDataRoot("K:\Moved")
    store.updateNewProjectDefaults({ ...DEFAULTS, baseFreq: 300 })
    const reopened = openStore(runtimeDir)
    expect(reopened.getAnalysisMemory()).toEqual({ keepClosedShown: true, budgetGb: 10 })
    expect(readAnalysisMemoryLimits(reopened)).toEqual({ keepClosedShown: true, budgetBytes: 10_000_000_000 })
  })

  test("GRL2.4: выбор подробного следа — нет поля значит нет; запись прочих полей его не теряет; негодное — нет", () => {
    const runtimeDir = nextRuntimeDir()
    const store = openStore(runtimeDir)
    expect(store.getDetailedTrail()).toBe(false)
    expect(store.updateDetailedTrail(true)).toBe(true)
    store.updateAnalysisMemory({ keepClosedShown: true, budgetGb: 10 })
    store.updateUserDataRoot("K:\\Moved")
    expect(openStore(runtimeDir).getDetailedTrail()).toBe(true)
    expect(store.updateDetailedTrail(false)).toBe(false)
    expect(store.getAnalysisMemory()).toEqual({ keepClosedShown: true, budgetGb: 10 })

    plantFile(runtimeDir, JSON.stringify({ schemaVersion: 1, userDataRoot: "", newProjectDefaults: null, detailedTrail: "yes" }))
    expect(openStore(runtimeDir).getDetailedTrail()).toBe(false)
  })

  test("AMS-D4: негодное значение в файле — умолчание ПО ПОЛЮ, без отказа; корень и умолчания читаются как есть", () => {
    const cases: ReadonlyArray<readonly [unknown, { keepClosedShown: boolean; budgetGb: number }]> = [
      [{ keepClosedShown: true, budgetGb: 0 }, { keepClosedShown: true, budgetGb: 3 }],
      [{ keepClosedShown: true, budgetGb: 65 }, { keepClosedShown: true, budgetGb: 3 }],
      [{ keepClosedShown: false, budgetGb: 2.5 }, { keepClosedShown: false, budgetGb: 3 }],
      [{ keepClosedShown: "yes", budgetGb: 64 }, { keepClosedShown: false, budgetGb: 64 }],
      [{ budgetGb: "10" }, MEMORY_DEFAULT],
      ["много", MEMORY_DEFAULT],
      [null, MEMORY_DEFAULT],
    ]
    for (const [value, expected] of cases) {
      const runtimeDir = nextRuntimeDir()
      plantFile(runtimeDir, JSON.stringify({ schemaVersion: 1, userDataRoot: "L:\Keep", newProjectDefaults: null, analysisMemory: value }))
      const store = openStore(runtimeDir)
      expect(store.getAnalysisMemory()).toEqual(expected)
      expect(store.getProjectSettings()).toEqual({ userDataRoot: "L:\Keep" })
    }
  })

  test("запись негодного значения — отказ стора, файл прежний", () => {
    const runtimeDir = nextRuntimeDir()
    const store = openStore(runtimeDir)
    store.updateAnalysisMemory({ keepClosedShown: false, budgetGb: 5 })
    const before = readFileSync(store.filePath, "utf8")
    for (const bad of [{ keepClosedShown: false, budgetGb: 0 }, { keepClosedShown: false, budgetGb: 65 }, { keepClosedShown: false, budgetGb: 1.5 }]) {
      expectRefusal(() => store.updateAnalysisMemory(bad), store.filePath, /budgetGb must be an integer from 1 to 64/)
    }
    expect(readFileSync(store.filePath, "utf8")).toBe(before)
  })
})
