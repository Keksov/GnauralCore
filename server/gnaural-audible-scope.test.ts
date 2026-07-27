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

  test("global tags outside the voices still change the fingerprint", () => {
    const voices = [voice(0, "0", entry(60, 200)), voice(1, "1", entry(60, 300))]
    expect(gnauralAudibleFingerprint(schedule(voices, 5))).not.toBe(
      gnauralAudibleFingerprint(schedule(voices, 1)),
    )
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
