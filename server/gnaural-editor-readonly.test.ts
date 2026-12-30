// ЗАМОК QF1 (F-0070, п. 4 замечаний критика) — СЕРВЕР РАЗЛИЧАЕТ «ЗАНЯТ» И «НЕЛЬЗЯ НАВСЕГДА».
//
// Сохранение пишет временный файл рядом, проверяет его движком и делает rename поверх документа. На
// Windows rename поверх документа отвечает EPERM в ДВУХ разных бедах (замер QF1, bun 1.3.13): документ
// открыт другой программой (пройдёт, когда отпустят — клиент повторяет и говорит «занят») и документ с
// атрибутом «только для чтения» (не пройдёт никогда). А запрет записи в папку даёт EPERM уже на
// создании временного файла. По коду их не различить, по stat документа — да.
//
// Что запирается: только чтение → 403 «read-only» (клиент: «файл только для чтения или нет прав»,
// повторы реже); запрет записи в папку → 403; держатель документа → прежний отказ Node с EPERM (клиент
// продолжает звать это «занят»). Во всех трёх случаях документ не тронут и `.tmp-` рядом не остался.
//
// Держатель — ОТДЕЛЬНЫЙ процесс Windows PowerShell (.NET FileStream, FileShare.Read) — та же подстановка,
// что в живом замке scenario-f0070-busy-write; отпускается закрытием stdin, PID свой.
//
// Linux и macOS (LMX7.2): держатель там записи не мешает, зато rename проходит и поверх файла «только для чтения», а новый
// файл получает права по умолчанию. Поэтому отказ — до записи, и права документа переходят к новому файлу.
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { createGnauralEditorStore, isGnauralEditorStoreError } from "./gnaural-editor-store"
import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const { gnauralExePath } = resolveGnauralExecutablePath()
const canRun = gnauralExeLocksEnabled("gnaural-editor-readonly.test.ts")
const onWindows = process.platform === "win32"
const POWERSHELL = "C:/WINDOWS/System32/WindowsPowerShell/v1.0/powershell.exe"

const scheduleXml = (aBaseFreq: number): string => [
  '<?xml version="1.0" encoding="UTF-8"?>',
  "<gnaural>",
  "  <title>только чтение</title>",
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
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const seedDocument = (): { readonly dir: string; readonly path: string } => {
  const dir = mkdtempSync(join(tmpdir(), "editor-readonly-"))
  temps.push(dir)
  const path = join(dir, "Документ.gnaural")
  writeFileSync(path, scheduleXml(200), "utf8")
  return { dir, path }
}

const icacls = async (aArgs: readonly string[]): Promise<void> => {
  const child = Bun.spawn(["icacls", ...aArgs], { stdout: "ignore", stderr: "ignore" })
  await child.exited
}

/** Отказ сохранения: статус (у своих ошибок стора) и текст. */
const refusalOf = async (aSave: Promise<unknown>): Promise<{ readonly status: number | null; readonly message: string; readonly code: string | null }> => {
  try {
    await aSave
  } catch (error) {
    return {
      status: isGnauralEditorStoreError(error) ? error.status : null,
      message: error instanceof Error ? error.message : String(error),
      code: typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : null,
    }
  }
  throw new Error("сохранение прошло, а должно было отказать")
}

describe.if(canRun)("QF1 п. 4: отказ сохранения — «занят» отдельно от «нельзя навсегда»", () => {
  test("документ «только для чтения» → 403 read-only; документ не тронут, .tmp- не остался", async () => {
    const { dir, path } = seedDocument()
    const store = createGnauralEditorStore(dir)
    const before = await store.loadDocument(path, [dir])
    chmodSync(path, 0o444)
    cleanups.push(() => chmodSync(path, 0o666))
    const refusal = await refusalOf(store.saveDocument({ path, content: scheduleXml(210), expectedModifiedAtMs: before.modifiedAtMs }, [dir]))
    expect(refusal.status).toBe(403)
    expect(refusal.message).toMatch(/read-only/)
    expect(readFileSync(path, "utf8")).toBe(scheduleXml(200))
    expect(readdirSync(dir)).toEqual(["Документ.gnaural"])
  })

  test("запрет записи в папку → 403; документ не тронут", async () => {
    const { dir, path } = seedDocument()
    const store = createGnauralEditorStore(dir)
    const before = await store.loadDocument(path, [dir])
    if (onWindows) {
      await icacls([dir, "/deny", `${process.env.USERNAME}:(WD,AD)`])
      cleanups.push(() => icacls([dir, "/remove:d", `${process.env.USERNAME}`]))
    } else {
      chmodSync(dir, 0o555)
      cleanups.push(() => chmodSync(dir, 0o755))
    }
    const refusal = await refusalOf(store.saveDocument({ path, content: scheduleXml(220), expectedModifiedAtMs: before.modifiedAtMs }, [dir]))
    expect(refusal.status).toBe(403)
    expect(refusal.message).toMatch(/No write permission/)
    expect(readFileSync(path, "utf8")).toBe(scheduleXml(200))
  })

  test.if(!onWindows)("права документа переходят к сохранённому файлу", async () => {
    const { dir, path } = seedDocument()
    const store = createGnauralEditorStore(dir)
    for (const mode of [0o600, 0o664]) {
      chmodSync(path, mode)
      const before = await store.loadDocument(path, [dir])
      await store.saveDocument({ path, content: scheduleXml(200 + mode), expectedModifiedAtMs: before.modifiedAtMs }, [dir])
      expect((statSync(path).mode & 0o777).toString(8)).toBe(mode.toString(8))
      expect(readFileSync(path, "utf8")).toBe(scheduleXml(200 + mode))
    }
  })

  // Под Windows ссылка на файл требует прав администратора или режима разработчика.
  test.if(!onWindows)("документ-ссылка: пишется настоящий файл, ссылка остаётся ссылкой", async () => {
    const { dir, path } = seedDocument()
    mkdirSync(join(dir, "ссылки"))
    const link = join(dir, "ссылки", "Ссылка.gnaural")
    symlinkSync(path, link)
    const store = createGnauralEditorStore(dir)
    const before = await store.loadDocument(link, [dir])
    await store.saveDocument({ path: link, content: scheduleXml(230), expectedModifiedAtMs: before.modifiedAtMs }, [dir])
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readFileSync(path, "utf8")).toBe(scheduleXml(230))
    expect([readdirSync(dir).sort(), readdirSync(join(dir, "ссылки"))]).toEqual([["Документ.gnaural", "ссылки"], ["Ссылка.gnaural"]])
  })

  test.if(onWindows)("документ держит другая программа → прежний отказ Node EPERM (клиент: «занят»), не 403", async () => {
    const { dir, path } = seedDocument()
    const store = createGnauralEditorStore(dir)
    const before = await store.loadDocument(path, [dir])
    const script = `$f=[System.IO.File]::Open('${path.replace(/'/g, "''")}','Open','Read','Read'); ` +
      "[Console]::Out.WriteLine('HELD'); [Console]::Out.Flush(); [void][Console]::In.ReadLine(); $f.Close()"
    const holder = Bun.spawn([POWERSHELL, "-NoProfile", "-NonInteractive", "-Command", script], { stdin: "pipe", stdout: "pipe", stderr: "ignore" })
    cleanups.push(async () => {
      holder.stdin.write("\n")
      holder.stdin.end()
      await Promise.race([holder.exited, Bun.sleep(5000)])
      if (holder.exitCode === null) holder.kill()
    })
    const reader = holder.stdout.getReader()
    let out = ""
    while (!out.includes("HELD")) {
      const { value, done } = await reader.read()
      if (done) throw new Error(`держатель не поднялся: ${out}`)
      out += new TextDecoder().decode(value)
    }
    const refusal = await refusalOf(store.saveDocument({ path, content: scheduleXml(230), expectedModifiedAtMs: before.modifiedAtMs }, [dir]))
    expect(refusal.status).toBeNull()
    expect(refusal.code).toBe("EPERM")
    expect(readFileSync(path, "utf8")).toBe(scheduleXml(200))
  }, 30_000)
})
