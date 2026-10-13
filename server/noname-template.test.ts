// ЗАМОК NP3.3 — ЗАГОТОВКА noname: ОДНА МОДЕЛЬ, ОДИН ФАЙЛ, ОДНА ПОДПИСЬ.
//
// ЗАЧЕМ ОН ЕСТЬ. NP-D3 задаёт критерий «непуст» через ИЛИ, и вторая его половина — «содержимое
// отличается от шаблона» — заставила правило заготовки переехать в GnauralCore
// (`ui/composables/noname-template.ts`): читателей стало два, а вторая копия правила и есть то
// расхождение, ради устранения которого написано NP-D16. Переезд создаёт РОВНО ОДИН новый способ
// сломаться: клиент будет сравнивать с МОДЕЛЬЮ заготовки, а сервер записывать ФАЙЛ, и если они
// когда-нибудь разойдутся, «Проект→Новый» начнёт либо спрашивать про нетронутый noname всегда,
// либо молча стирать работу. Этот набор и стоит ровно на этом стыке.
//
// ПОЧЕМУ В НАБОРЕ СЕРВЕРА. Направление импорта здесь установлено: серверный код берёт в GnauralCore
// (`GTrackVoice`, `serializeVoiceBlock`, `VOICE_TYPES`, а `project-store.test.ts` — саму
// `buildNonameTemplateXml`); обратного направления в репозитории нет, и заводить его ради теста
// значило бы связать GnauralCore с хостом.
//
// ЧТО ЗДЕСЬ ЗАПЕРТО, СНИЗУ ВВЕРХ:
//   1. БАЙТЫ ФАЙЛА НЕ ИЗМЕНИЛИСЬ ПЕРЕЕЗДОМ. Эталон документа лежит в этом файле литералом — это
//      не вторая копия правила, а регрессионная база: «тот же XML на тех же умолчаниях» было
//      условием переезда, и условие, которое нечем проверить, — обещание.
//   2. ФАЙЛ ВЫВЕДЕН ИЗ МОДЕЛИ, а не написан рядом с ней: блок `<voice>` документа обязан совпасть с
//      тем, что `serializeVoiceBlock` пишет по голосу ИЗ МОДЕЛИ заготовки.
//   3. РЕШАЮЩЕЕ: то, что клиент строит как модель, обязано совпасть с тем, что сервер записал в
//      файл, — ПОДПИСЬЮ СОДЕРЖИМОГО, а не похожестью строк. Читает файл при этом не второй парсер,
//      а НАСТОЯЩИЙ движок (`Gnaural.exe --dump-schedule`): между файлом и моделью редактора стоит
//      именно он, и любая его особенность (например, печать чисел через `FormatFloat('0.000', …)`)
//      обязана быть учтена, а не обойдена.
//
// НЕТ exe — файл красный (один падающий тест); пункты 1 и 2 при этом идут всегда. На машине без
// сборки пункт 3 пропускается только явно — GNAURAL_EXE_LOCKS=skip, со строкой в выводе (GCY-D34).
import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Протокол владельца расписания — GnauralCore (GCY3.1, GCY-D23), через его серверный реэкспорт.
import type { GnauralScheduleData } from "./protocol"
import { scheduleContentSignature } from "../ui/composables/gtrack-model"
import { serializeVoiceBlock } from "../ui/composables/gtrack-xml"
import { gnauralExeLocksEnabled } from "./gnaural-exe-locks"
import { resolveGnauralExecutablePath } from "./gnaural-path"
import {
  NONAME_TITLE,
  buildNonameTemplateSchedule,
  buildNonameTemplateXml,
  type NewProjectDefaults,
} from "./noname-template"
import { nonameTemplateSignature } from "../ui/composables/noname-template"

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
// GCY3.3 (GCY-D34): нет собранного exe — файл красный; громкий пропуск только по GNAURAL_EXE_LOCKS=skip
// (gnaural-exe-locks.ts, решение владельца 2026-10-13).
const HAS_EXE = gnauralExeLocksEnabled("noname-template.test.ts")

/** NP-D23 — умолчания, которые владелец видит в Настройках по умолчанию. */
const ROUND: NewProjectDefaults = {
  durationSec: 60,
  baseFreq: 100,
  beatFreq: 10,
  volL: 0.5,
  volR: 0.5,
  voiceTypeIndex: 0,
}

/**
 * Умолчания, которые НЕ укладываются в точность ни файла, ни дампа: семь знаков после запятой.
 * Владелец имеет право их набрать (поля Настроек только зажимают границы, но не округляют), и
 * именно на них ломается наивное сравнение «сырые умолчания против дампа». Числа выбраны так,
 * чтобы каждая ступень округления была ВИДНА, а не совпала случайно.
 */
const AWKWARD: NewProjectDefaults = {
  durationSec: 12.3456789,
  baseFreq: 100.1234567,
  beatFreq: 7.7777777,
  volL: 0.3333333,
  volR: 0.5,
  voiceTypeIndex: 0,
}

/**
 * ЭТАЛОН ДОКУМЕНТА на умолчаниях NP-D23 — байт в байт то, что сервер писал до переезда правила
 * (снято с HEAD перед правкой и сверено программно на пяти наборах умолчаний). Это РЕГРЕССИОННАЯ
 * БАЗА, а не второе описание заготовки: правило живёт в одном месте, а здесь стоит его отпечаток,
 * чтобы «переезд ничего не изменил» было утверждением, а не обещанием.
 */
const GOLDEN_ROUND_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  "<gnaural>",
  "  <title>noname</title>",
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
  '      <entry duration="60" basefreq="100" beatfreq="10" volume_left="0.5" volume_right="0.5"/>',
  '      <entry duration="0" basefreq="100" beatfreq="10" volume_left="0.5" volume_right="0.5"/>',
  "    </entries>",
  "  </voice>",
  "</gnaural>",
  "",
].join("\n")

describe("заготовка noname: переезд правила не изменил файл (NP3.3)", () => {
  test("документ на умолчаниях NP-D23 — байт в байт прежний", () => {
    expect(buildNonameTemplateXml(ROUND)).toBe(GOLDEN_ROUND_XML)
  })

  // Ступень ФАЙЛА видна здесь и только здесь: `formatXmlNumber` режет дробное до шести знаков.
  // Числа в документе обязаны остаться СЫРЫМИ умолчаниями, приведёнными к форме файла, — округление
  // «как у дампа» в документ проникать не должно, иначе сервер начал бы писать не то, что просили.
  test("неудобные умолчания доезжают до документа шестью знаками, а не тремя", () => {
    const xml = buildNonameTemplateXml(AWKWARD)

    expect(xml).toContain('<entry duration="12.345679" basefreq="100.123457" beatfreq="7.777778" volume_left="0.333333" volume_right="0.5"/>')
    expect(xml).toContain('<entry duration="0" basefreq="100.123457" beatfreq="7.777778" volume_left="0.333333" volume_right="0.5"/>')
  })

  test("блок <voice> документа — это голос ИЗ МОДЕЛИ, а не собранный рядом с ней", () => {
    for (const defaults of [ROUND, AWKWARD]) {
      const schedule = buildNonameTemplateSchedule(defaults)
      const expected = serializeVoiceBlock(schedule.voices[0]!, schedule.cyclic, "  ")
      expect(buildNonameTemplateXml(defaults)).toContain(`\n  ${expected}\n`)
    }
  })

  test("модель заготовки говорит то же, что документные теги", () => {
    const schedule = buildNonameTemplateSchedule(ROUND)

    expect(schedule.title).toBe(NONAME_TITLE)
    expect(schedule.loopCount).toBe(1)
    expect(schedule.cyclic).toBe(false)
    expect(schedule.totalTimeSec).toBe(ROUND.durationSec)
    expect(schedule.voices).toHaveLength(1)
    expect(schedule.voices[0]!.points.map((aPoint) => aPoint.timeSec)).toEqual([0, ROUND.durationSec])
    // NP-D16 присылает ПОЛНУЮ частоту биений; модель хранит половину.
    expect(schedule.voices[0]!.points[0]!.beatFreqHalf).toBe(ROUND.beatFreq / 2)
  })
})

// --- РЕШАЮЩИЙ ЗАМОК -----------------------------------------------------------------------------
//
// Читателем файла здесь работает движок, а не наш парсер: он и есть то, через что содержимое
// доходит до модели редактора в живой программе (`--dump-schedule` → `scheduleContentSignature`).
// Проверять этот стык копией парсера на TypeScript значило бы проверять копию.

const runDump = (aPath: string): GnauralScheduleData => {
  const proc = Bun.spawnSync([gnauralExePath, "--dump-schedule", aPath], { cwd: gnauralCwd })
  if (proc.exitCode !== 0) {
    throw new Error(`--dump-schedule вышел с кодом ${proc.exitCode}: ${proc.stderr.toString()}`)
  }

  return JSON.parse(proc.stdout.toString()) as GnauralScheduleData
}

/** Подпись содержимого ФАЙЛА глазами редактора: те же две функции, что зовёт живой клиент. */
const signatureOfWrittenFile = (aDir: string, aName: string, aDefaults: NewProjectDefaults): string => {
  const path = join(aDir, aName)
  writeFileSync(path, buildNonameTemplateXml(aDefaults), "utf8")
  // Список сгенерированных (preparse) голосов пуст по построению: заготовку пишет редактор, а не
  // генератор, — как и в живом клиенте на свежем noname.
  return scheduleContentSignature(runDump(path), [])
}

describe.if(HAS_EXE)("заготовка noname: модель клиента == файл сервера (NP3.3, живой Gnaural.exe)", () => {
  const dir = mkdtempSync(join(tmpdir(), "np33-template-"))

  test("ГЛАВНОЕ: подпись модели заготовки сходится с подписью записанного файла (NP-D23)", () => {
    expect(nonameTemplateSignature(ROUND)).toBe(signatureOfWrittenFile(dir, "round.gnaural", ROUND))
  })

  // ТА ЖЕ ПРОВЕРКА НА НЕУДОБНЫХ ЧИСЛАХ — и она здесь не для полноты. Между умолчаниями и моделью
  // стоят ДВЕ ступени округления: файл (шесть знаков, `formatXmlNumber`) и дамп (ровно три,
  // `jsonLogFloat3` = `FormatFloat('0.000', …)`, SharedPasCore/JsonLogWriter.pas:194). На круглых
  // умолчаниях обе ступени невидимы, и зелёное выше ничего бы о них не сказало.
  test("ГЛАВНОЕ: сходится и на умолчаниях с семью знаками после запятой", () => {
    expect(nonameTemplateSignature(AWKWARD)).toBe(signatureOfWrittenFile(dir, "awkward.gnaural", AWKWARD))
  })

  // Обе ступени названы поимённо: если движок сменит точность печати, покраснеет ЭТОТ тест и
  // скажет, какое именно число разъехалось, — а не главные выше загадочным несовпадением подписей.
  test("ступени округления — те, что названы: файл шесть знаков, дамп ровно три", () => {
    const path = join(dir, "awkward-stages.gnaural")
    writeFileSync(path, buildNonameTemplateXml(AWKWARD), "utf8")
    const entry = runDump(path).voices[0]!.entries[0]!

    expect(entry.durationSec).toBe(12.346)
    expect(entry.baseFreqStart).toBe(100.123)
    // Полная частота режется до шести знаков В ФАЙЛЕ (7.777778), пополам делит движок, и печатает
    // он уже ПОЛОВИНУ — тремя знаками.
    expect(entry.beatFreqHalfStart).toBe(3.889)
    expect(entry.volLStart).toBe(0.333)
    expect(entry.volRStart).toBe(0.5)
  })

  // У ЗАМКА ЕСТЬ ЗУБЫ (память «Assertions that pass by themselves»): подписи сходятся не потому, что
  // сравниваются две одинаковые константы. Другие умолчания — другая подпись, с обеих сторон.
  test("зубы: другие умолчания дают ДРУГУЮ подпись, и обе стороны меняются вместе", () => {
    const other: NewProjectDefaults = { ...ROUND, baseFreq: 137 }

    expect(nonameTemplateSignature(other)).not.toBe(nonameTemplateSignature(ROUND))
    expect(signatureOfWrittenFile(dir, "other.gnaural", other))
      .not.toBe(signatureOfWrittenFile(dir, "round2.gnaural", ROUND))
    expect(nonameTemplateSignature(other)).toBe(signatureOfWrittenFile(dir, "other2.gnaural", other))
  })

  // Порядок ключей в подписи — это JSON.stringify по порядку ВСТАВКИ (BM-D3), поэтому модель
  // заготовки обязана собираться в том же порядке, что `scheduleToEditable`. Отдельной проверки на
  // это не нужно: перестановка ключа немедленно роняет главные тесты выше. Здесь остаётся сказать
  // об этом читателю — и заодно показать, что подпись НЕ пуста и не вырождена.
  test("подпись — настоящее содержимое, а не пустая строка", () => {
    const signature = nonameTemplateSignature(ROUND)

    expect(signature.length).toBeGreaterThan(100)
    expect(signature).toContain(`"title":"${NONAME_TITLE}"`)
    expect(signature).toContain('"cyclic":false')
  })

  test("уборка временного каталога", () => {
    rmSync(dir, { recursive: true, force: true })
    expect(existsSync(dir)).toBe(false)
  })
})
