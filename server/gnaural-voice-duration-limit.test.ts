// point-time-bound PTB1.1 (F-0121, владелец 2026-11-22: «Баг: граница в поле + движок», затем «27 ч, как в
// движке»). Движок считает время голоса в сэмплах типа Cardinal (absoluteStart/absoluteEnd,
// FcurrentSampleCount, csc), поэтому у суммы длительностей голоса есть предел — High(Cardinal) / 44100
// ≈ 97391,5486 с (27 ч 03 мин). PTB-D1: число не подобрано, это ёмкость счётчика.
//
// ЧТО БЫЛО ДО ПРАВКИ (замер 2026-11-22 на Gnaural.exe HEAD):
//   * 97392 с → `--dump-schedule` exit 0, но конец голоса 0.451 с; 1e12 с → 37508.957 с — время МОЛЧА
//     заворачивалось;
//   * 3e14 и дальше (фазз набрал 1.5e31 в поле «Время») → «ERROR: Invalid floating point operation»;
//   * `--validate-strict` на всех этих файлах — `{"ok":true}`.
// ПОСЛЕ (PTB-D2): `--validate-strict` отвечает `ok:false` с находкой `voice-too-long` на entry, где сумма
// перешла предел (код выхода 0, как у всех его находок — уточнение PTB-D2), а `--dump-schedule` —
// ненулевым кодом и внятной причиной вместо EInvalidOp. Что прошло проверку, то дампится (QA-I108).
//
// Замки через ЖИВОЙ Gnaural.exe: правило живёт в Pascal. GNAURAL_EXE переопределяет путь — так этот же
// набор прогоняется на копии старой сборки (red-before). Нет exe — файл красный; громкий пропуск —
// только по GNAURAL_EXE_LOCKS=skip (GCY-D34).
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const HAS_EXE = gnauralExeLocksEnabled("gnaural-voice-duration-limit.test.ts")

/** NP7.8: та же граница на вызов движка, что у соседних exe-наборов. */
const EXE_TEST_TIMEOUT_MS = 60_000

/** Ёмкость счётчика сэмплов движка в секундах — формула PTB-D1, не значение из Pascal. */
const LIMIT_SEC = 4294967295 / 44100

interface StrictIssue {
  readonly voiceId: number
  readonly entryIndex: number
  readonly code: string
  readonly value?: string
  readonly actual?: number
  readonly max?: number
}

/** Голос из двух точек: первая длится `aFirst`, вторая `aSecond` (по умолчанию 0 — сумма равна `aFirst`). */
const scheduleXml = (aFirst: string, aSecond = "0"): string => `<?xml version="1.0" encoding="UTF-8"?>
<gnaural>
  <title>ptb</title>
  <loops>1</loops>
  <voice>
    <description>v</description>
    <id>0</id>
    <type>0</type>
    <entries>
      <entry duration="${aFirst}" basefreq="220" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
      <entry duration="${aSecond}" basefreq="220" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
    </entries>
  </voice>
</gnaural>
`

describe.if(HAS_EXE)("PTB1.1: предел длины голоса в движке (F-0121)", () => {
  let dir = ""
  let seq = 0

  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "gnaural-ptb-")) })
  afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

  function run(aMode: "--validate-strict" | "--dump-schedule", aXml: string): {
    exitCode: number
    stdout: string
    stderr: string
  } {
    const filePath = join(dir, `case-${seq += 1}.gnaural`)
    writeFileSync(filePath, aXml)
    const proc = Bun.spawnSync([gnauralExePath, aMode, filePath], { cwd: gnauralCwd })
    return { exitCode: proc.exitCode ?? -1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() }
  }

  function strict(aXml: string): { exitCode: number; ok: boolean; issues: StrictIssue[] } {
    const r = run("--validate-strict", aXml)
    const parsed = r.stdout.trim() === "" ? { ok: false, issues: [] } : JSON.parse(r.stdout) as { ok: boolean; issues: StrictIssue[] }
    return { exitCode: r.exitCode, ...parsed }
  }

  /** Концы entry голоса по дампу. */
  function dumpEnds(aXml: string): number[] {
    const r = run("--dump-schedule", aXml)
    expect(r.stderr).toBe("")
    expect(r.exitCode).toBe(0)
    const dump = JSON.parse(r.stdout) as { voices: { entries: { endSec: number }[] }[] }
    return dump.voices[0]!.entries.map((e) => e.endSec)
  }

  // Под пределом всё как раньше: оба режима принимают файл, и конец голоса — настоящий, не завёрнутый.
  test.each([
    ["97381 + 10 = 97391 с", "97381", "10", 97391],
    ["97391.548 с — за тысячную до предела", "97391.548", "0", 97391.548],
  ])("под пределом (%s) — принят, конец голоса верный", (_label, aFirst, aSecond, aEnd) => {
    const xml = scheduleXml(aFirst, aSecond)
    const s = strict(xml)
    expect(s.exitCode).toBe(0)
    expect(s.issues).toEqual([])
    expect(s.ok).toBe(true)
    const ends = dumpEnds(xml)
    // До сотых: дамп печатает три знака и на 97391.548 отдаёт 97391.547 (замер на exe HEAD). Заворачивание,
    // от которого этот замок стережёт, — это ошибка в тысячи секунд, а не в тысячную.
    expect(ends[ends.length - 1]).toBeCloseTo(aEnd, 2)
  }, EXE_TEST_TIMEOUT_MS)

  // Над пределом: от «чуть за» (было тихое заворачивание) до значения фазза F-0121 (было EInvalidOp).
  test.each([
    ["97382 + 10 = 97392 с", "97382", "10", 1],
    ["97391.549 с — за тысячную после предела", "97391.549", "0", 0],
    ["1e12 с", "1e12", "0", 0],
    ["3e14 с", "3e14", "0", 0],
    ["1.5003827962299739e+31 с — значение фазза F-0121", "1.5003827962299739e+31", "0", 0],
  ])("над пределом (%s) — strict отказывает, дамп называет причину", (_label, aFirst, aSecond, aEntryIndex) => {
    const xml = scheduleXml(aFirst, aSecond)

    const s = strict(xml)
    expect(s.exitCode).toBe(0)
    expect(s.ok).toBe(false)
    const issue = s.issues.find((i) => i.code === "voice-too-long")
    expect(issue).toBeDefined()
    expect(issue!.voiceId).toBe(0)
    expect(issue!.entryIndex).toBe(aEntryIndex)
    expect(issue!.max).toBeCloseTo(LIMIT_SEC, 6)
    expect(issue!.actual).toBeGreaterThan(LIMIT_SEC)

    const d = run("--dump-schedule", xml)
    expect(d.exitCode).not.toBe(0)
    expect(d.stderr).not.toContain("Invalid floating point operation")
    expect(d.stderr).toContain("longer than the engine limit")
    expect(d.stderr).toContain("97391.549") // предел в тексте — ffFixed, три знака
  }, EXE_TEST_TIMEOUT_MS)
})
