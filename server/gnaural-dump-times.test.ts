// long-file-journal LFJ1.1 (F-0153, владелец 2026-12-24: «Исправить расчёт времени в движке; журнал и отмена должны
// переживать закрытие при любой длине файла»). `--dump-schedule` обязан называть время точки тем же, каким его задаёт
// файл (сумма длительностей entry до неё), при любой длине голоса — до предела движка 97391 с (PTB-D1).
//
// ЧТО БЫЛО: `absoluteStart / GNAURAL_SAMPLE_RATE` в GnauralSchedule.pas FPC считал в Single — константа нетипизирована и в
// Single влезает точно. До часа ошибка не видна в трёх знаках дампа, дальше точки сдвигались на 1–2 мс, а у предела — до
// 7 мс (замер 2026-12-24). Модель редактора строится из дампа, подпись журнала сверяется с ней посимвольно: после закрытия
// и открытия журнал не узнавал файл — отмена пропадала или появлялся лишний шаг.
//
// Замок через ЖИВОЙ Gnaural.exe: расчёт живёт в Pascal. GNAURAL_EXE переопределяет путь — так этот же набор прогоняется
// на копии старой сборки (red-before). Длина 300 с — контроль: она зелёная и на старой.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const HAS_EXE = gnauralExeLocksEnabled("gnaural-dump-times.test.ts")

/** NP7.8: та же граница на вызов движка, что у соседних exe-наборов. */
const EXE_TEST_TIMEOUT_MS = 60_000

const VOICES = 10
const POINTS = 40

interface DumpVoice {
  readonly totalDurationSec: number
  readonly entries: readonly { startSec: number; endSec: number; durationSec: number }[]
}

/** Время в целых мс — тогда разности точны, и файл с ожиданием не расходятся на вычитании. */
const msText = (aMs: number): string => (aMs / 1000).toFixed(3)

const scheduleXml = (aVoicesMs: readonly (readonly number[])[]): string => `<?xml version="1.0" encoding="UTF-8"?>
<gnaural>
  <title>lfj</title>
  <loops>1</loops>
${aVoicesMs.map((aTimes, aVoice) => `  <voice>
    <description>v${aVoice}</description>
    <id>${aVoice}</id>
    <type>0</type>
    <entries>
${aTimes.slice(1).map((aEnd, i) => `      <entry duration="${msText(aEnd - aTimes[i]!)}" basefreq="220" beatfreq="10" volume_left="0.5" volume_right="0.5"/>`).join("\n")}
    </entries>
  </voice>`).join("\n")}
</gnaural>
`

/** Точки голосов в мс: 0, случайные (свой генератор с зерном — прогон повторим), конец. */
function voiceTimes(aTotalMs: number): number[][] {
  let seed = 7
  const rnd = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647
  return Array.from({ length: VOICES }, () =>
    [0, ...Array.from({ length: POINTS - 1 }, () => Math.floor(rnd() * aTotalMs)), aTotalMs].sort((aA, aB) => aA - aB))
}

describe.if(HAS_EXE)("LFJ1.1: время точек в дампе = время в файле (F-0153)", () => {
  let dir = ""
  let seq = 0

  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "gnaural-lfj-")) })
  afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

  function dump(aVoicesMs: readonly (readonly number[])[]): { totalTimeSec: number; voices: DumpVoice[] } {
    const filePath = join(dir, `case-${seq += 1}.gnaural`)
    writeFileSync(filePath, scheduleXml(aVoicesMs))
    const proc = Bun.spawnSync([gnauralExePath, "--dump-schedule", filePath], { cwd: gnauralCwd })
    expect(proc.stderr.toString()).toBe("")
    expect(proc.exitCode).toBe(0)
    return JSON.parse(proc.stdout.toString()) as { totalTimeSec: number; voices: DumpVoice[] }
  }

  test.each([
    ["300 с — контроль", 300_000],
    ["2 ч", 7_200_000],
    ["15000 с — конец голоса в случае F-0153", 15_000_000],
    ["8 ч", 28_800_000],
    ["97391.548 с — за тысячную до предела движка", 97_391_548],
  ])("длина %s", (_label, aTotalMs) => {
    const times = voiceTimes(aTotalMs)
    const result = dump(times)
    expect(result.voices).toHaveLength(VOICES)
    // Разница названа списком: на красном видно, какие точки и насколько уехали.
    const drift: string[] = []
    result.voices.forEach((aVoice, v) => {
      expect(aVoice.entries).toHaveLength(POINTS)
      aVoice.entries.forEach((aEntry, i) => {
        const start = times[v]![i]! / 1000
        const end = times[v]![i + 1]! / 1000
        if (aEntry.startSec !== start) drift.push(`голос ${v} entry ${i}: startSec ${aEntry.startSec}, в файле ${start}`)
        if (aEntry.endSec !== end) drift.push(`голос ${v} entry ${i}: endSec ${aEntry.endSec}, в файле ${end}`)
      })
      // Замыкающая точка модели стоит на конце последнего entry: разойдётся с длиной — дамп противоречит сам себе.
      const closing = aVoice.entries[aVoice.entries.length - 1]!.endSec
      if (closing !== result.totalTimeSec) drift.push(`голос ${v}: замыкающая точка ${closing}, totalTimeSec ${result.totalTimeSec}`)
    })
    expect(result.totalTimeSec).toBe(aTotalMs / 1000)
    expect(drift).toEqual([])
  }, EXE_TEST_TIMEOUT_MS)
})
