// ЗАМОК (F-0062) — инвариант QA-I65: путь расписания и его соседей Unicode СКВОЗЬ ВЕСЬ путь.
// Каталог с не-ASCII символами не ломает ни `load`, ни запуск препарсер-генератора, ни `loaded.file`.
//
// ЧТО СТЕРЕЖЁТСЯ. Движок целиком работает в UTF-8 (JF6.4, Gnaural.pas), а Windows отдаёт ANSI-вариант
// каждой границы: CreateProcessA читает переданные байты как кодовую страницу системы (GetACP), а
// RTL возвращает имена файлов в DefaultRTLFileSystemCodePage, который syswin.inc ставит равным той же
// GetACP — не UTF-8. Обе границы молчат: они не отказывают, они подменяют байты. Замок ловит обе.
//
// ПОЧЕМУ КАТАЛОГ КОПИРУЕТСЯ ЦЕЛИКОМ. Предмет первой границы — ЗАПУСК ПОДПРОЦЕССА, а он случается
// только у расписания с <entry type="preparse" generator="…">. `examples/circle` — единственная
// фикстура, которая тащит с собой генератор (circle.exe рядом с circle.gnaural), и генератор ищется
// ОТНОСИТЕЛЬНО каталога расписания. Фикстура-одиночка (голый .gnaural без соседей) зеленела бы и на
// сломанном движке: без запуска подпроцесса CreateProcess не вызывается вовсе.
//
// ПОЧЕМУ СРАВНЕНИЕ `loaded.file` ПОБАЙТОВОЕ. Вторая граница НЕ теряет буквы: кириллица представима
// в ACP=1251, и «на глаз» строка может выглядеть целой. Ломается метка: ExpandFileName возвращает
// байты 1251 в строке, которую движок дальше метит CP_UTF8, и в трубу уезжает не UTF-8. Проверка
// «содержит кириллицу» этого не увидит, проверка «равно тому, что послали» — увидит. Поэтому
// сравнивается ровно та строка, что ушла в команде, после JSON.parse ответа.
//
// ПОЧЕМУ КОНТРОЛЬ — ТА ЖЕ КОПИЯ ПО ASCII-ПУТИ. Красный в основном тесте обязан объясняться ТОЛЬКО
// не-ASCII путём. Вторая копия того же каталога в чисто ASCII-каталоге проходит тот же `load` с тем
// же генератором: она зелена по обе стороны починки, и её падение означало бы среду (нет exe, нет
// FPC-рантайма, занят диск), а не F-0062.
//
// ПОЧЕМУ БЕЗ ЗВУКА. `load` устройство не открывает — генератор запускается на разборе расписания.
// Ни одного `start`; в конце `quit`.
//
// КРАСНЫЙ ДО ПОЧИНКИ (числа сессии — см. tests.json T-107): ack `load` кириллического пути приходил
// с ok:false и «Failed to start preparse generator process: …\circle.exe (error code 2)»
// (ERROR_FILE_NOT_FOUND), а на фикстуре без генератора `loaded.file` возвращался как
// EF BF BD… — по одному U+FFFD на каждую кириллическую букву. Контроль по ASCII-пути был зелён.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, afterEach, describe, expect, test } from "bun:test"

import { gnauralExeLocksEnabled, requireTrackedFixture } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const CORPUS_DIR = resolve(import.meta.dir, "../examples/circle")
requireTrackedFixture(join(CORPUS_DIR, "circle.gnaural"))
const canRun = gnauralExeLocksEnabled("gnaural-cyrillic-path.test.ts")

/** Граница отказа: у самого движка таймаут генератора — 30 с (generatorTimeoutMs, GnauralSchedule.pas). */
const WAIT_MS = 40_000

interface LoadResult {
  readonly ack: { ok: boolean; error?: string } | null
  readonly loaded: Record<string, unknown> | null
  readonly stderr: string
}

const spawned: ChildProcessWithoutNullStreams[] = []
const temps: string[] = []

afterEach(() => {
  for (const child of spawned) child.kill()
  spawned.length = 0
})

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
  temps.length = 0
})

const sleep = (aMs: number): Promise<void> => new Promise((aResolve) => setTimeout(aResolve, aMs))

/**
 * Копия каталога пофайлово, а НЕ через fs.cpSync: на Windows cpSync портит не-ASCII путь назначения
 * (измерено на node 22.18 — «проверка» легла на диск как «РїСЂРѕРІРµСЂРєР°», то есть UTF-8,
 * прочитанный как 1251). copyFileSync/mkdirSync такого не делают. В examples/circle нет подкаталогов.
 */
const copyCorpusInto = (aTargetDir: string): void => {
  mkdirSync(aTargetDir, { recursive: true })
  for (const name of readdirSync(CORPUS_DIR)) copyFileSync(join(CORPUS_DIR, name), join(aTargetDir, name))
}

const loadOnce = async (aFile: string): Promise<LoadResult> => {
  const child = spawn(gnauralExePath, ["--server"], { cwd: gnauralCwd, stdio: ["pipe", "pipe", "pipe"] })
  spawned.push(child)

  const lines: string[] = []
  let stderr = ""
  let buffered = ""
  child.stdout.on("data", (aChunk: Buffer) => {
    buffered += aChunk.toString("utf8")
    const parts = buffered.split("\n")
    buffered = parts.pop() ?? ""
    for (const part of parts) if (part.trim() !== "") lines.push(part.trim())
  })
  child.stderr.on("data", (aChunk: Buffer) => {
    stderr += aChunk.toString("utf8")
  })

  const pick = (aMarker: string): string | undefined => lines.find((aLine) => aLine.includes(aMarker))
  const ackLine = (): string | undefined => pick('"stdio_ack"')

  child.stdin.write(`${JSON.stringify({ cmd: "load", file: aFile })}\n`)

  const deadline = Date.now() + WAIT_MS
  while (ackLine() === undefined && Date.now() < deadline) await sleep(50)
  // Событие `loaded` печатается рядом с ack; дать ему долететь, но не ждать впустую при ok:false.
  const settle = Date.now() + 2_000
  while (pick('"loaded"') === undefined && Date.now() < settle) await sleep(50)

  child.stdin.write(`${JSON.stringify({ cmd: "quit" })}\n`)
  await sleep(300)
  child.kill()

  const rawAck = ackLine()
  const rawLoaded = pick('"loaded"')
  return {
    ack: rawAck === undefined ? null : JSON.parse(rawAck),
    loaded: rawLoaded === undefined ? null : JSON.parse(rawLoaded),
    stderr,
  }
}

const hex = (aValue: string): string => Buffer.from(aValue, "utf8").toString("hex")

describe.if(canRun)("QA-I65: не-ASCII путь расписания доходит до движка целиком", () => {
  const makeCyrillicStand = (): string => {
    const root = mkdtempSync(join(tmpdir(), "mw-кириллица-"))
    temps.push(root)
    const dir = join(root, "проверка")
    copyCorpusInto(dir)
    renameSync(join(dir, "circle.gnaural"), join(dir, "круг.gnaural"))
    return join(dir, "круг.gnaural")
  }

  const makeAsciiStand = (): string => {
    const root = mkdtempSync(join(tmpdir(), "mw-f0062-ascii-"))
    temps.push(root)
    const dir = join(root, "control")
    copyCorpusInto(dir)
    renameSync(join(dir, "circle.gnaural"), join(dir, "krug.gnaural"))
    return join(dir, "krug.gnaural")
  }

  test("КИРИЛЛИЦА в каталоге И в имени файла: load проходит, генератор запускается, loaded.file вернулся байт в байт", async () => {
    const cyrillicFile = makeCyrillicStand()
    const asciiFile = makeAsciiStand()

    const reference = await loadOnce(asciiFile)
    expect(reference.ack?.ok).toBe(true)
    expect(reference.loaded).not.toBeNull()

    const actual = await loadOnce(cyrillicFile)

    if (actual.ack?.ok !== true) {
      throw new Error(
        `load кириллического пути отказал: ${actual.ack?.error ?? "(ack не пришёл)"}\n` +
          `  путь: ${cyrillicFile}\n  stderr: ${actual.stderr.trim()}`,
      )
    }
    expect(actual.loaded).not.toBeNull()

    const returned = String(actual.loaded?.file ?? "")
    if (returned !== cyrillicFile) {
      throw new Error(
        `loaded.file не равен посланному пути\n  послано: ${cyrillicFile}\n  hex:     ${hex(cyrillicFile)}\n` +
          `  вернулось: ${returned}\n  hex:     ${hex(returned)}`,
      )
    }

    // Загрузилось именно ТО расписание, а не пустышка: длительность, голоса и весь дамп совпадают
    // с эталонной копией того же корпуса по ASCII-пути.
    expect(actual.loaded?.duration).toBe(reference.loaded?.duration as number)
    expect(actual.loaded?.voices).toBe(reference.loaded?.voices as number)
    expect(actual.loaded?.loops).toBe(reference.loaded?.loops as number)
    expect(JSON.stringify(actual.loaded?.schedule)).toBe(JSON.stringify(reference.loaded?.schedule))
  }, 120_000)

  test("КОНТРОЛЬ: та же копия корпуса по ASCII-пути грузится — красный выше объясняется только не-ASCII путём", async () => {
    const asciiFile = makeAsciiStand()

    const result = await loadOnce(asciiFile)

    expect(result.ack?.ok).toBe(true)
    expect(result.loaded).not.toBeNull()
    expect(result.loaded?.file).toBe(asciiFile)
    expect(result.loaded?.voices).toBe(2)
  }, 120_000)
})
