// incremental-resynth IR1.1 (IR-D2): the audible-scope reduction behind the render/tile cache key.
//
// The property under test: the fingerprint must ignore exactly what the synth ignores (a muted
// voice's synthesis parameters), keep what the synth still reads from a muted voice (its total
// duration -> the schedule's total time -> the length of the render), and stay conservative wherever
// the XML does not let it prove inaudibility (a preparse generator, a missing duration).

import { describe, expect, test } from "bun:test"

import { audibleScopeXml, gnauralAudibleFingerprint } from "./gnaural-audible-scope"

const entry = (aDuration: number, aBaseFreq: number): string =>
  `<entry duration="${aDuration}" volume_left="0.5" volume_right="0.5" beatfreq="10" basefreq="${aBaseFreq}"/>`

const voice = (aId: number, aMute: string, aEntries: string): string =>
  [
    "  <voice>",
    `    <id>${aId}</id>`,
    "    <type>0</type>",
    `    <voice_mute>${aMute}</voice_mute>`,
    "    <entries>",
    `      ${aEntries}`,
    "    </entries>",
    "  </voice>",
  ].join("\n")

const schedule = (aVoices: readonly string[], aLoops = 1): string =>
  ["<gnaural>", `  <loops>${aLoops}</loops>`, "  <overallvolume_left>1.0</overallvolume_left>", ...aVoices, "</gnaural>"].join("\n")

describe("audibleScopeXml (IR-D2)", () => {
  test("a muted voice's synthesis parameters do not reach the fingerprint", () => {
    const before = schedule([voice(0, "0", entry(60, 200)), voice(1, "1", entry(60, 300))])
    const after = schedule([voice(0, "0", entry(60, 200)), voice(1, "1", entry(60, 999))])
    expect(gnauralAudibleFingerprint(after)).toBe(gnauralAudibleFingerprint(before))
  })

  test("re-shaping a muted voice's entries at the same TOTAL duration keeps the fingerprint", () => {
    // The "a point was added to an inaudible voice" case: one 60 s entry becomes 20 s + 40 s.
    const before = schedule([voice(0, "0", entry(60, 200)), voice(1, "1", entry(60, 300))])
    const after = schedule([
      voice(0, "0", entry(60, 200)),
      voice(1, "1", `${entry(20, 300)}${entry(40, 310)}`),
    ])
    expect(gnauralAudibleFingerprint(after)).toBe(gnauralAudibleFingerprint(before))
  })

  test("changing a muted voice's TOTAL duration changes the fingerprint (it sets the render length)", () => {
    // calibrateVoice sums durations for every voice, muted or not, and the schedule's total time is
    // the max over voices — so this genuinely produces a different (longer) WAV.
    const before = schedule([voice(0, "0", entry(60, 200)), voice(1, "1", entry(60, 300))])
    const after = schedule([voice(0, "0", entry(60, 200)), voice(1, "1", entry(90, 300))])
    expect(gnauralAudibleFingerprint(after)).not.toBe(gnauralAudibleFingerprint(before))
  })

  test("editing an AUDIBLE voice changes the fingerprint", () => {
    const before = schedule([voice(0, "0", entry(60, 200)), voice(1, "1", entry(60, 300))])
    const after = schedule([voice(0, "0", entry(60, 201)), voice(1, "1", entry(60, 300))])
    expect(gnauralAudibleFingerprint(after)).not.toBe(gnauralAudibleFingerprint(before))
  })

  test("unmuting a voice changes the fingerprint", () => {
    const before = schedule([voice(0, "0", entry(60, 200)), voice(1, "1", entry(60, 300))])
    const after = schedule([voice(0, "0", entry(60, 200)), voice(1, "0", entry(60, 300))])
    expect(gnauralAudibleFingerprint(after)).not.toBe(gnauralAudibleFingerprint(before))
  })

  test("only the exact value \"1\" counts as muted — mirrors GnauralSchedule's string compare", () => {
    // Mute := getChildText(...) = '1' (GnauralSchedule.pas:729). Anything else is AUDIBLE, so its
    // parameters must still reach the fingerprint.
    const before = schedule([voice(0, "2", entry(60, 300))])
    const after = schedule([voice(0, "2", entry(60, 999))])
    expect(gnauralAudibleFingerprint(after)).not.toBe(gnauralAudibleFingerprint(before))
    expect(audibleScopeXml(before)).toBe(before)
  })

  test("a muted voice with a preparse generator is kept verbatim (duration is unknowable here)", () => {
    const generated = '<entry type="preparse" generator="circle.exe" steps="60" duration="60"/>'
    const before = schedule([voice(0, "0", entry(60, 200)), voice(1, "1", generated)])
    const after = schedule([
      voice(0, "0", entry(60, 200)),
      voice(1, "1", '<entry type="preparse" generator="circle.exe" steps="90" duration="60"/>'),
    ])
    expect(gnauralAudibleFingerprint(after)).not.toBe(gnauralAudibleFingerprint(before))
  })

  test("a muted voice with an unparseable duration is kept verbatim", () => {
    const before = schedule([voice(0, "1", '<entry volume_left="0.5"/>')])
    expect(audibleScopeXml(before)).toBe(before)
  })

  test("AUDIBLE global tags outside the voices still change the fingerprint", () => {
    // F-0009: <loops> used to be in this test as well. It is not audible to any consumer of this
    // fingerprint — see the canonicalizeInaudible suite below — so it moved there.
    const voices = [voice(0, "0", entry(60, 200)), voice(1, "1", entry(60, 300))]
    const withVolume = schedule(voices).replace("<overallvolume_left>1.0", "<overallvolume_left>0.5")
    expect(gnauralAudibleFingerprint(withVolume)).not.toBe(gnauralAudibleFingerprint(schedule(voices)))
  })

  test("deleting a muted voice changes the fingerprint (the render can get shorter)", () => {
    const before = schedule([voice(0, "0", entry(60, 200)), voice(1, "1", entry(120, 300))])
    const after = schedule([voice(0, "0", entry(60, 200))])
    expect(gnauralAudibleFingerprint(after)).not.toBe(gnauralAudibleFingerprint(before))
  })

  test("the reduction is idempotent — the marker is not itself a voice block", () => {
    const once = audibleScopeXml(schedule([voice(0, "0", entry(60, 200)), voice(1, "1", entry(60, 300))]))
    expect(audibleScopeXml(once)).toBe(once)
    expect(once).toContain('<muted-voice id="1"')
  })

  test("a schedule with no voices passes through unchanged (HTTP/WS key compatibility)", () => {
    const xml = "<gnaural><loops>5</loops></gnaural>"
    expect(audibleScopeXml(xml)).toBe(xml)
  })
})

// F-0009 (forest-run, владелец 2026-08-07: «в каких-то ситуациях происходит ложный запрос на полный
// пересчёт»): правка, не меняющая ни одного сэмпла, двигала отпечаток — а значит промахивалась мимо
// кэша рендера (на ForestMeditation это 264 МБ WAV) и осиротила все тайлы.
//
// Что здесь НЕ проверяется на глазок: каждый тег ниже сверен с парсером
// GnauralCore/cli/core/GnauralSchedule.pas — единственным, кто превращает файл в звук.
describe("canonicalizeInaudible (F-0009)", () => {
  const meta = (aTitle: string, aDescription: string, aAuthor: string): string =>
    ["<gnaural>", `  <title>${aTitle}</title>`, `  <schedule_description>${aDescription}</schedule_description>`,
      `  <author>${aAuthor}</author>`, "  <loops>1</loops>", "  <overallvolume_left>1.0</overallvolume_left>",
      "  <stereoswap>0</stereoswap>", voice(0, "0", entry(60, 200)), "</gnaural>"].join("\n")

  test("название, описание и автор не двигают отпечаток (в синтез не идут — GnauralSchedule.pas:850-856, только в JSON-дамп)", () => {
    expect(gnauralAudibleFingerprint(meta("Б", "другое описание", "кто-то")))
      .toBe(gnauralAudibleFingerprint(meta("А", "описание", "автор")))
  })

  test("<loops> не двигает отпечаток: КАЖДЫЙ его потребитель рендерит один луп", () => {
    // spectrogram-audio-source.ts:139,186 (WS-путь графиков) и MindWaveCore/server/server.ts:329
    // (HTTP-путь плеера/экспорта) переписывают <loops>1</loops> ДО рендера; дискриминатор кэша
    // буквально "single-loop". Отпечаток же считался по исходному XML.
    const one = meta("А", "о", "а")
    expect(gnauralAudibleFingerprint(one.replace("<loops>1", "<loops>7"))).toBe(gnauralAudibleFingerprint(one))
  })

  test("производная бухгалтерия и невычитываемые теги не двигают отпечаток", () => {
    // totaltime/voicecount/totalentrycount/date/graphview — парсер не читает их ВООБЩЕ.
    const base = "<gnaural><date>Fri Oct  8 11:13:52 2010\n</date><totaltime>1500</totaltime>" +
      "<voicecount>1</voicecount><totalentrycount>2</totalentrycount><graphview>1</graphview>" +
      `<overallvolume_left>1.0</overallvolume_left>${voice(0, "0", entry(60, 200))}</gnaural>`
    const touched = base
      .replace("<date>Fri Oct  8 11:13:52 2010\n</date>", "<date>Sat Aug  8 00:00:00 2026\n</date>")
      .replace("<totaltime>1500", "<totaltime>1500.0000001")
      .replace("<totalentrycount>2", "<totalentrycount>3")
      .replace("<graphview>1", "<graphview>0")
    expect(gnauralAudibleFingerprint(touched)).toBe(gnauralAudibleFingerprint(base))
  })

  test("ЛОВУШКА: имя НЕ-PCM голоса не двигает отпечаток, а имя PCM-голоса ДВИГАЕТ (это путь к wav)", () => {
    // GnauralSchedule.pas:790-802 — у vtPCM (=2) voice.Description И ЕСТЬ AudioFilePath.
    // В ForestMeditation так живут 30 голосов из 31: обнулить имя огулом = отдать чужой звук.
    const named = (aType: number, aName: string): string =>
      ["<gnaural><overallvolume_left>1.0</overallvolume_left>", "  <voice>", `    <description>${aName}</description>`,
        "    <id>0</id>", `    <type>${aType}</type>`, "    <voice_mute>0</voice_mute>",
        `    <entries>${entry(60, 200)}</entries>`, "  </voice>", "</gnaural>"].join("\n")
    expect(gnauralAudibleFingerprint(named(0, "Второе имя"))).toBe(gnauralAudibleFingerprint(named(0, "Первое имя")))
    expect(gnauralAudibleFingerprint(named(2, "01Nature.wav"))).not.toBe(gnauralAudibleFingerprint(named(2, "00Nature.wav")))
  })

  test("цвет и скрытость голоса не двигают отпечаток (уходят только в JSON — :927, :931)", () => {
    const decorated = (aColor: string, aHidden: string): string =>
      ["<gnaural><overallvolume_left>1.0</overallvolume_left>", "  <voice>", "    <id>0</id>", "    <type>0</type>",
        "    <voice_mute>0</voice_mute>", `    <mindwave_color>${aColor}</mindwave_color>`,
        `    <mindwave_hidden>${aHidden}</mindwave_hidden>`, `    <entries>${entry(60, 200)}</entries>`,
        "  </voice>", "</gnaural>"].join("\n")
    expect(gnauralAudibleFingerprint(decorated("#ff0000", "1"))).toBe(gnauralAudibleFingerprint(decorated("#00ff00", "0")))
  })

  test("НЕГАТИВНЫЕ: слышимое канонизация съесть не имеет права", () => {
    const base = meta("А", "о", "а")
    const cases: readonly (readonly [string, string, string])[] = [
      ["громкость", "<overallvolume_left>1.0", "<overallvolume_left>0.5"],
      ["стереосвоп", "<stereoswap>0", "<stereoswap>1"],
      ["mute голоса", "<voice_mute>0", "<voice_mute>1"],
      ["тип голоса", "<type>0", "<type>2"],
      ["частота точки", 'basefreq="200"', 'basefreq="201"'],
    ]
    for (const [name, from, to] of cases) {
      expect(`${name}: ${gnauralAudibleFingerprint(base.replace(from, to))}`)
        .not.toBe(`${name}: ${gnauralAudibleFingerprint(base)}`)
    }
    // Цикличность — наш тег, и он ЗВУЧИТ (JF-D16: последняя точка становится терминальной).
    expect(gnauralAudibleFingerprint(base.replace("<loops>1</loops>", "<loops>1</loops><mindwave_cyclic>0</mindwave_cyclic>")))
      .not.toBe(gnauralAudibleFingerprint(base))
  })
})

// sam-voice SAM2.2 (SAM-D14): движок без типа 7 играет SAM как бинауральный голос, а версии движка ключ
// кэша не знает — без метки старый WAV отдавался бы за новый звук. Метка стоит только там, где SAM слышен.
describe("отпечаток и голос SAM (sam-voice SAM-D14)", () => {
  const typed = (aType: number, aMute: string, aDepth = ""): string =>
    `<voice><id>0</id><type>${aType}</type><voice_mute>${aMute}</voice_mute><entries>` +
    `<entry duration="60" volume_left="0.5" volume_right="0.5" beatfreq="10" basefreq="200"${aDepth}/></entries></voice>`
  const file = (...aVoices: string[]): string =>
    `<gnaural><loops>1</loops><overallvolume_left>1.0</overallvolume_left>${aVoices.join("")}</gnaural>`
  const DEPTH = ' mindwave_sam_depth="90"'

  test("без слышимого SAM отпечаток прежний побайтово (эталон снят кодом до правки)", () => {
    expect(gnauralAudibleFingerprint(file(typed(0, "0")))).toBe("12d79c7dd5c6ea10dc78745d139b36e69b59603c")
    expect(gnauralAudibleFingerprint(file(typed(0, "0"), typed(7, "1", DEPTH)))).toBe("45a282ddaf8ed9911a42d1decdbc168f337890de")
  })

  test("слышимый SAM несёт метку, замьюченный и чужой тип с тем же атрибутом — нет", () => {
    // Первое число — отпечаток, под которым прежний движок сохранил бы этот же текст бинауральным звуком.
    expect(gnauralAudibleFingerprint(file(typed(7, "0", DEPTH)))).not.toBe("33b5f239baa35dbc1782f02442050eaca087c1a0")
    expect(gnauralAudibleFingerprint(file(typed(7, "1", DEPTH)))).toBe("df7fc700082fb81cdee5f5fb31fd619ef1d285c4")
    expect(gnauralAudibleFingerprint(file(typed(0, "0", DEPTH)))).toBe("9d2762855fb4991a2793780d5ded88f6b80a6075")
  })

  test("глубина слышимого голоса двигает отпечаток, замьюченного — нет", () => {
    const other = ' mindwave_sam_depth="45"'
    expect(gnauralAudibleFingerprint(file(typed(7, "0", other)))).not.toBe(gnauralAudibleFingerprint(file(typed(7, "0", DEPTH))))
    expect(gnauralAudibleFingerprint(file(typed(7, "1", other)))).toBe(gnauralAudibleFingerprint(file(typed(7, "1", DEPTH))))
  })
})

// noise-voice NV2.3 (NV-D20): то же для «Шума» — тип 8, метка `noise:1`.
describe("отпечаток и голос «Шум» (noise-voice NV-D20)", () => {
  const typed = (aType: number, aMute: string, aExtra = "", aTags = ""): string =>
    `<voice><id>0</id><type>${aType}</type><voice_mute>${aMute}</voice_mute>${aTags}<entries>` +
    `<entry duration="60" volume_left="0.5" volume_right="0.5" beatfreq="0" basefreq="0"${aExtra}/></entries></voice>`
  const file = (...aVoices: string[]): string =>
    `<gnaural><loops>1</loops><overallvolume_left>1.0</overallvolume_left>${aVoices.join("")}</gnaural>`
  const FLOW = ' mindwave_noise_flow="50"'

  test("слышимый «Шум» несёт метку, замьюченный и чужой тип — отпечаток прежний побайтово (эталоны сняты прежним кодом)", () => {
    expect(gnauralAudibleFingerprint(file(typed(8, "0", FLOW)))).not.toBe("18d36578373843c006f0ef96888887f7f863de54")
    expect(gnauralAudibleFingerprint(file(typed(8, "1", FLOW)))).toBe("df7fc700082fb81cdee5f5fb31fd619ef1d285c4")
    expect(gnauralAudibleFingerprint(file(typed(0, "0", FLOW)))).toBe("73be7d71f1be5805a7c57bd9808e1e1119603f88")
    expect(gnauralAudibleFingerprint(file(typed(7, "0")))).toBe("741b1cb7e97a979628c5c27715e0caf475343f44") // метка SAM не сдвинулась
  })

  test("рядом с SAM метки стоят обе: отпечаток не равен ни одному из прежних", () => {
    const both = file(typed(7, "0"), typed(8, "0"))
    expect(gnauralAudibleFingerprint(both)).not.toBe("a606bf140a0c4b3b7537527b46f9a71b2476bc0c")
  })

  test("кривая и цвет слышимого голоса двигают отпечаток, замьюченного — нет", () => {
    const other = (aMute: string): string => gnauralAudibleFingerprint(file(typed(8, aMute, ' mindwave_noise_flow="51"')))
    const colored = (aMute: string): string => gnauralAudibleFingerprint(file(typed(8, aMute, FLOW, "<mindwave_noise_color>white</mindwave_noise_color>")))
    const plain = (aMute: string): string => gnauralAudibleFingerprint(file(typed(8, aMute, FLOW)))
    expect(new Set([plain("0"), other("0"), colored("0")]).size).toBe(3)
    expect(new Set([plain("1"), other("1"), colored("1")]).size).toBe(1)
  })
})
