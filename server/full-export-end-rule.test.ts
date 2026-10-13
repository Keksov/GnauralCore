// new-project NP7.12 (NP-D40, владелец 2026-09-24: «Короткий замолкает»): ключ кэша ПОЛНОГО экспорта.
//
// Движок теперь кончает петлю по самому длинному голосу с длительностью, а не по первому
// кончившемуся. Звук меняется ровно у расписаний, где таких голосов два и больше и кончаются они не
// вместе (endRuleDiscriminator из GnauralCore). Контентные ключи сдвигает сам отпечаток
// (gnauralAudibleFingerprint), но полный экспорт — `renderGnauralAudioFile` в `audio-render.ts` — ключуется
// по size+mtime исходника, отпечатка у него нет. Без куска в его дискриминаторе неотредактированный
// файл отдал бы из кэша прежний экспорт, оборванный на коротком голосе.
//
// ПОЧЕМУ ВЫРАЖЕНИЕ ЧИТАЕТСЯ ИЗ ИСХОДНИКА. До GCY3.6 функция жила в `MindWaveCore/server/server.ts`,
// который поднимает `Bun.serve` прямо при импорте, так что позвать `renderGnauralAudioFile` из набора
// было нельзя; с GCY3.6 (шаг 6a) замок переехал вместе с ней в GnauralCore и читает её новый дом —
// `audio-render.ts`, — тем же способом. Переписанная здесь копия формулы дискриминатора ничего не
// сказала бы о том, что делает сервер: убери кусок из `audio-render.ts` — копия осталась бы зелёной.
// Поэтому замок берёт ДОСЛОВНО то выражение массива, которое стоит в `renderGnauralAudioFile`,
// вычисляет его на настоящих функциях GnauralCore и кладёт в настоящий getAudioOutputCachePath.
//
// Правило, которое запирается (тот же принцип, что у fallbackDurationDiscriminator, NP2.5):
//   * затронутое расписание — ДРУГОЙ ключ, чем до NP-D40;
//   * незатронутое — ключ прежний байт в байт (иначе сборка с NP-D40 обнулила бы дисковый кэш зря).

import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { getAudioOutputCachePath } from "./audio-cache-key"
import {
  endRuleDiscriminator,
  fallbackDurationDiscriminator,
} from "./gnaural-fallback-duration"

// --- выражение дискриминатора из audio-render.ts ------------------------------------------------

const RENDER_SOURCE = readFileSync(join(import.meta.dir, "audio-render.ts"), "utf8").replace(/\r\n/g, "\n")

/** Текст массива `discriminator: [ ... ]` внутри `renderGnauralAudioFile` — ровно то, что сервер
 *  вычисляет на каждый запрос полного экспорта. */
function exportDiscriminatorSource(): string {
  const start = RENDER_SOURCE.indexOf("const renderGnauralAudioFile = async (")
  if (start < 0) throw new Error("audio-render.ts: renderGnauralAudioFile not found")
  const body = RENDER_SOURCE.slice(start)
  const match = /discriminator:\s*(\[[\s\S]*?\])\.filter\(/.exec(body)
  if (match === null) throw new Error("audio-render.ts: renderGnauralAudioFile has no `discriminator: [...]`")
  // Комментарии внутри массива движку выражения не нужны.
  return match[1]!.replace(/\/\/[^\n]*/g, "")
}

/** Вычислить выражение сервера: те же имена, те же функции. Мьют проекта здесь пуст (его правило
 *  запирает другой набор), Настройки не присланы — как у расписания с собственным концом. */
function serverExportDiscriminator(aEffectiveXml: string): string {
  const evaluate = new Function(
    "voiceMuteFingerprint",
    "muteMap",
    "fallbackDurationDiscriminator",
    "fallbackDurationSec",
    "endRuleDiscriminator",
    "effectiveXml",
    `return ${exportDiscriminatorSource()}`,
  ) as (...aArgs: unknown[]) => string[]
  const parts = evaluate(
    () => "",
    new Map<number, boolean>(),
    fallbackDurationDiscriminator,
    () => null,
    endRuleDiscriminator,
    aEffectiveXml,
  )
  return parts.filter((aPart) => aPart !== "").join("|")
}

/** Дискриминатор полного экспорта ДО NP-D40 — [мьют, fallback]; с ним сравнивается «прежний ключ». */
const legacyExportDiscriminator = (aEffectiveXml: string): string =>
  ["", fallbackDurationDiscriminator(aEffectiveXml, null)].filter((aPart) => aPart !== "").join("|")

// --- фикстуры -----------------------------------------------------------------------------------

const voice = (aId: number, aEntries: string): string =>
  `<voice><id>${aId}</id><type>0</type><description>v${aId}</description>` +
  `<voice_mute>0</voice_mute><voice_mono>0</voice_mono><entries>${aEntries}</entries></voice>`
const entry = (aDuration: number): string =>
  `<entry duration="${aDuration}" basefreq="200" beatfreq="10" volume_left="0.5" volume_right="0.5"/>`
const schedule = (aVoices: readonly string[]): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<gnaural><title>NP712</title><loops>3</loops>` +
  `<overallvolume_left>1</overallvolume_left><overallvolume_right>1</overallvolume_right>` +
  `<stereoswap>0</stereoswap>${aVoices.join("")}</gnaural>\n`

/** Затронуто NP-D40: голоса 12 с и 5 с — до правки экспорт обрывался на 5-й секунде каждой петли. */
const AFFECTED = schedule([voice(1, entry(6) + entry(6)), voice(2, entry(2) + entry(3))])
/** Не затронуто: один голос с длительностью и одноточечный рядом. */
const SINGLE = schedule([voice(1, entry(6) + entry(6)), voice(2, entry(0))])
/** Не затронуто: голоса равной длины. */
const EQUAL = schedule([voice(1, entry(6) + entry(6)), voice(2, entry(4) + entry(8))])

const dir = mkdtempSync(join(tmpdir(), "np712-export-key-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** Ключ полного экспорта так, как его строит сервер: путь + size+mtime + вид + дискриминатор. */
async function exportKeys(aName: string, aXml: string): Promise<{ server: string; legacy: string; discriminator: string }> {
  const src = join(dir, `${aName}.gnaural`)
  writeFileSync(src, aXml)
  const discriminator = serverExportDiscriminator(aXml)
  return {
    server: await getAudioOutputCachePath(src, "wav", dir, discriminator),
    legacy: await getAudioOutputCachePath(src, "wav", dir, legacyExportDiscriminator(aXml)),
    discriminator,
  }
}

describe("NP-D40: ключ полного экспорта (renderGnauralAudioFile) следует правилу конца расписания", () => {
  test("выражение дискриминатора в audio-render.ts содержит кусок правила конца рядом с fallback", () => {
    const source = exportDiscriminatorSource()
    expect(source).toContain("fallbackDurationDiscriminator(effectiveXml, fallbackDurationSec())")
    expect(source).toContain("endRuleDiscriminator(effectiveXml)")
  })

  test("затронутое расписание получает ДРУГОЙ ключ, чем до NP-D40 (старый экспорт не отдаётся)", async () => {
    const keys = await exportKeys("affected", AFFECTED)
    expect(keys.discriminator).toBe("end:longest")
    expect(keys.server).not.toBe(keys.legacy)
  })

  test("незатронутые расписания сохраняют ключ байт в байт (дисковый кэш переживает правку)", async () => {
    for (const [name, xml] of [["single", SINGLE], ["equal", EQUAL]] as const) {
      const keys = await exportKeys(name, xml)
      expect(`${name}: ${keys.discriminator}`).toBe(`${name}: `)
      expect(`${name}: ${keys.server}`).toBe(`${name}: ${keys.legacy}`)
    }
  })
})
