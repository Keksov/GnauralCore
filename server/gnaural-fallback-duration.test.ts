// new-project NP2.5 (NP-D20): замки на предикат «у расписания есть конец» и на форму флага.
//
// Главный замок здесь — НЕ табличка ожиданий, а СВЕРКА С ДВИЖКОМ: для каждой фикстуры живой
// Gnaural.exe зовётся ровно тем же `-o` без флага, каким его зовёт сервер, и его ответ обязан
// совпасть с предикатом — exit 1 «schedule has no duration» ровно там, где предикат сказал false.
// Правило живёт в Pascal (GnauralSchedule.pas: TVoice.hasDuration / TGnauralSchedule.hasDuration),
// и переписанная на TS копия имеет смысл только до тех пор, пока это совпадение проверяется; иначе
// сервер начнёт ключевать кэш по своему представлению о движке, а не по движку.
//
// Нет exe — файл красный (один падающий тест); громкий пропуск — только по GNAURAL_EXE_LOCKS=skip (GCY-D34).
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"

import {
  fallbackDurationArgs,
  fallbackDurationDiscriminator,
  scheduleHasDuration,
} from "./gnaural-fallback-duration"

const EXE = resolveGnauralExecutablePath().gnauralExePath
const HAS_EXE = gnauralExeLocksEnabled("gnaural-fallback-duration.test.ts")
const RENDER_TIMEOUT_MS = 60_000

// --- фикстуры ------------------------------------------------------------------------------------
//
// Длительности нарочно КОРОТКИЕ (1 с): набор гоняет движок на каждой фикстуре, и меряется здесь не
// звук, а ответ «есть конец / нет конца».

const voice = (aId: number, aEntries: string): string => `  <voice>
    <id>${aId}</id>
    <type>0</type>
    <description>v${aId}</description>
    <voice_mute>0</voice_mute>
    <voice_mono>0</voice_mono>
    <entries>${aEntries}</entries>
  </voice>`

const entry = (aDuration: string): string =>
  `<entry duration="${aDuration}" basefreq="200" beatfreq="10" volume_left="0.5" volume_right="0.5"/>`

/** Обычный голос: 1 с. */
const NORMAL_VOICE = voice(1, `${entry("1")}${entry("0")}`)
/** NP-D19: одна точка = один entry с duration="0". */
const FLAT_VOICE = voice(2, entry("0"))
/** NP-D19: ноль entries — то, что пишет редактор, опустошив голос. */
const EMPTY_VOICE = voice(3, "")
/** engine-stdin-reader: значения приходят из stdin, entries у голоса нет по построению. */
const EXTERNAL_VOICE = voice(4, `<entry type="external" input="stdin" basefreq="200" beatfreq="10" volume_left="0.5" volume_right="0.5"/>`)

const schedule = (aVoices: readonly string[]): string => `<?xml version="1.0" encoding="UTF-8"?>
<gnaural>
  <title>NP25</title>
  <loops>1</loops>
  <overallvolume_left>1</overallvolume_left>
  <overallvolume_right>1</overallvolume_right>
  <stereoswap>0</stereoswap>
${aVoices.join("\n")}
</gnaural>
`

/** Фикстуры, про которые ОТВЕТ ДВИЖКА достижим без внешних программ: `<entry type="preparse">`
 *  требует живого генератора на диске, и его случай проверяется только предикатом (см. шапку
 *  модуля: из XML настоящие entry такого голоса не видны вовсе). */
const ENGINE_CASES: readonly (readonly [string, string, boolean])[] = [
  ["обычный голос", schedule([NORMAL_VOICE]), true],
  ["единственный голос — одноточечный", schedule([FLAT_VOICE]), false],
  ["единственный голос — пустой", schedule([EMPTY_VOICE]), false],
  ["голосов нет вовсе (noname после удаления последнего)", schedule([]), false],
  ["все голоса без длительности", schedule([FLAT_VOICE, EMPTY_VOICE]), false],
  ["смешанное: обычный + пустой + одноточечный", schedule([EMPTY_VOICE, NORMAL_VOICE, FLAT_VOICE]), true],
  ["единственный голос — external stdin", schedule([EXTERNAL_VOICE]), false],
  ["external stdin рядом с обычным", schedule([EXTERNAL_VOICE, NORMAL_VOICE]), true],
  ["замьюченный голос ТОЖЕ владеет временем", schedule([NORMAL_VOICE.replace("<voice_mute>0", "<voice_mute>1")]), true],
  ["нечитаемая длительность считается нулём", schedule([voice(5, entry("abc"))]), false],
  ["длительности без атрибута нет", schedule([voice(6, "<entry basefreq=\"200\"/>")]), false],
  ["отрицательная сумма не владеет временем", schedule([voice(7, `${entry("-2")}${entry("1")}`)]), false],
  ["дробная длительность с точкой", schedule([voice(8, entry("0.5"))]), true],
]

describe("NP-D20: scheduleHasDuration — правило предиката", () => {
  for (const [label, xml, expected] of ENGINE_CASES) {
    test(`${label} -> ${expected}`, () => {
      expect(scheduleHasDuration(xml)).toBe(expected)
    })
  }

  test("preparse-голос считается владеющим временем: из XML его entry не видны", () => {
    const preparse = voice(9, '<entry type="preparse" generator="gen.exe"/>')
    expect(scheduleHasDuration(schedule([preparse]))).toBe(true)
    // И регистр значения атрибута не решает: движок сравнивает их CompareText.
    expect(scheduleHasDuration(schedule([voice(9, '<entry type="PreParse" generator="gen.exe"/>')]))).toBe(true)
  })

  test("регистр значений у external stdin тоже не решает", () => {
    const shouty = EXTERNAL_VOICE.replace('type="external"', 'type="External"').replace('input="stdin"', 'input="STDIN"')
    expect(scheduleHasDuration(schedule([shouty]))).toBe(false)
  })

  test("entry ВНЕ <entries> движок не читает — и предикат тоже", () => {
    const stray = `  <voice>
    <id>10</id>
    <type>0</type>
    ${entry("30")}
    <entries></entries>
  </voice>`
    expect(scheduleHasDuration(schedule([stray]))).toBe(false)
  })
})

describe("NP-D19/NP-D20: форма флага и правило кэша", () => {
  test("умолчаний нет (NP-D16) — флага нет", () => {
    expect(fallbackDurationArgs(null)).toEqual([])
  })

  test("неположительное значение флага не подставляется", () => {
    expect(fallbackDurationArgs(0)).toEqual([])
    expect(fallbackDurationArgs(-1)).toEqual([])
    expect(fallbackDurationArgs(Number.NaN)).toEqual([])
  })

  test("секунды пишутся С ТОЧКОЙ", () => {
    expect(fallbackDurationArgs(60)).toEqual(["--fallback-duration", "60"])
    expect(fallbackDurationArgs(1.5)).toEqual(["--fallback-duration", "1.5"])
  })

  test("расписание С длительностью не тащит длительность в ключ кэша", () => {
    expect(fallbackDurationDiscriminator(schedule([NORMAL_VOICE]), 60)).toBe("")
  })

  test("расписание БЕЗ длительности тащит — и разные Настройки дают разный ключ", () => {
    const xml = schedule([FLAT_VOICE])
    expect(fallbackDurationDiscriminator(xml, 60)).toBe("fb:60")
    expect(fallbackDurationDiscriminator(xml, 120)).toBe("fb:120")
  })

  test("без присланных умолчаний ключ не меняется ни у кого", () => {
    expect(fallbackDurationDiscriminator(schedule([FLAT_VOICE]), null)).toBe("")
    expect(fallbackDurationDiscriminator(schedule([NORMAL_VOICE]), null)).toBe("")
  })
})

// --- сверка с движком ----------------------------------------------------------------------------

describe.if(HAS_EXE)("NP-D20: предикат совпадает с движком (живой Gnaural.exe)", () => {
  const dir = mkdtempSync(join(tmpdir(), "np25-hasdur-"))
  let seq = 0
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  const renderWithoutFlag = (aXml: string): { exitCode: number; stderr: string; exists: boolean } => {
    seq += 1
    const schedulePath = join(dir, `case-${seq}.gnaural`)
    const outPath = join(dir, `out-${seq}.wav`)
    writeFileSync(schedulePath, aXml)
    // РОВНО тот argv, которым зовёт сервер, когда умолчания не присланы: флага нет.
    const proc = Bun.spawnSync([EXE, schedulePath, "-o", outPath], {
      cwd: dirname(EXE),
      timeout: RENDER_TIMEOUT_MS,
    })
    if (proc.exitedDueToTimeout === true) {
      throw new Error(`gnaural did not finish: ${schedulePath}`)
    }
    return { exitCode: proc.exitCode ?? -1, stderr: proc.stderr.toString(), exists: existsSync(outPath) }
  }

  for (const [label, xml, expected] of ENGINE_CASES) {
    test(`${label}: движок и предикат согласны (${expected})`, () => {
      const result = renderWithoutFlag(xml)
      expect(scheduleHasDuration(xml)).toBe(expected)

      if (expected) {
        expect(result.exitCode).toBe(0)
        expect(result.exists).toBe(true)
      } else {
        // NP-D20: не пустой wav, а отказ, называющий нужный флаг.
        expect(result.exitCode).toBe(1)
        expect(result.exists).toBe(false)
        expect(result.stderr).toContain("--fallback-duration")
      }
    })
  }
})
