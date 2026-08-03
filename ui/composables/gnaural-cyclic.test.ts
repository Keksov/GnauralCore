// journal-first JF6.1 (JF-D16, owner 2026-08-02, requirement 11): «давай введём атрибут
// "циклическое расписание" для всего расписания (по умолчанию on)… если он off, то последняя точка
// трактуется буквально».
//
// The rule lives in the FPC source (cli/core/GnauralSchedule.pas: calibrateVoice), so it is tested
// where it lives — by driving the real binary, like gtrack-xml.test.ts and gnaural-validate-strict.
// Skipped when the exe is absent (a checkout without a build).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const EXE = resolve(import.meta.dir, '..', '..', 'cli', 'build', 'x64', 'Gnaural.exe')
const HAS_EXE = existsSync(EXE)

interface DumpEntry {
  readonly durationSec: number
  readonly baseFreqStart: number
  readonly baseFreqEnd: number
  readonly volLStart: number
  readonly volLEnd: number
}
interface DumpVoice { readonly entries: readonly DumpEntry[] }
interface Dump { readonly cyclic?: boolean; readonly voices: readonly DumpVoice[] }

/** Three points: 100 Hz at full volume, 200 Hz, then a terminal 300 Hz at silence. */
const FILE = (flag: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<gnaural>
  <title>cyclic</title>
  <loops>1</loops>${flag}
  <voice>
    <description>v</description>
    <id>0</id>
    <type>0</type>
    <entrycount>3</entrycount>
    <entries>
      <entry duration="10" basefreq="100" beatfreq="10" volume_left="1" volume_right="1"/>
      <entry duration="10" basefreq="200" beatfreq="10" volume_left="1" volume_right="1"/>
      <entry duration="0" basefreq="300" beatfreq="10" volume_left="0" volume_right="0"/>
    </entries>
  </voice>
</gnaural>
`

describe.if(HAS_EXE)('gnaural <mindwave_cyclic> (JF6.1)', () => {
  let dir = ''
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gnaural-cyclic-')) })
  afterAll(() => { if (dir !== '') rmSync(dir, { recursive: true, force: true }) })

  const dump = async (flag: string, name: string): Promise<Dump> => {
    const path = join(dir, `${name}.gnaural`)
    writeFileSync(path, FILE(flag))
    const child = Bun.spawn([EXE, '--dump-schedule', path], { stdout: 'pipe', stderr: 'pipe' })
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    if (code !== 0) throw new Error(`dump exit ${code}: ${err}`)
    return JSON.parse(out) as Dump
  }

  test('no tag = cyclic: the last entry wraps back to the first point (unchanged behaviour)', async () => {
    const d = await dump('', 'plain')
    expect(d.cyclic).toBeUndefined() // the field is absent, so existing signatures do not move
    const e = d.voices[0]!.entries
    expect(e.length).toBe(3)
    expect(e[2]!.baseFreqEnd).toBe(100) // wrapped to entry 0 — the 300 Hz is nowhere in the audio
    expect(e[2]!.volLEnd).toBe(1)
    expect(e[1]!.baseFreqEnd).toBe(300) // the approach to the last point is stored, and always was
  })

  test('<mindwave_cyclic>1</> is the same as no tag at all', async () => {
    const on = await dump('\n  <mindwave_cyclic>1</mindwave_cyclic>', 'on')
    const plain = await dump('', 'plain2')
    expect(on.cyclic).toBeUndefined()
    expect(on).toEqual(plain)
  })

  test('<mindwave_cyclic>0</> makes the last point literal: the terminal entry is its own end', async () => {
    const d = await dump('\n  <mindwave_cyclic>0</mindwave_cyclic>', 'off')
    expect(d.cyclic).toBe(false)
    const e = d.voices[0]!.entries
    expect(e[2]!.baseFreqEnd).toBe(300) // its own start, NOT entry 0's 100 Hz
    expect(e[2]!.volLEnd).toBe(0)
    // and the segment before it still fades INTO those values — the point of the whole flag
    expect(e[1]!.volLStart).toBe(1)
    expect(e[1]!.volLEnd).toBe(0)
  })

  test('the flag changes nothing else about the dump', async () => {
    const off = await dump('\n  <mindwave_cyclic>0</mindwave_cyclic>', 'off2')
    const on = await dump('', 'on2')
    expect(off.voices[0]!.entries[0]).toEqual(on.voices[0]!.entries[0]) // only the tail differs
    expect(off.voices[0]!.entries.length).toBe(on.voices[0]!.entries.length)
  })
})

describe.if(HAS_EXE)('gnaural --validate-strict: cyclic rules (JF6.1)', () => {
  let dir = ''
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gnaural-cyclic-strict-')) })
  afterAll(() => { if (dir !== '') rmSync(dir, { recursive: true, force: true }) })

  const validate = async (xml: string, name: string): Promise<{ ok: boolean; issues: { code: string }[] }> => {
    const path = join(dir, `${name}.gnaural`)
    writeFileSync(path, xml)
    const child = Bun.spawn([EXE, '--validate-strict', path], { stdout: 'pipe', stderr: 'pipe' })
    const [out, , code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    if (out.trim() === '') throw new Error(`validate produced nothing (exit ${code})`)
    return JSON.parse(out) as { ok: boolean; issues: { code: string }[] }
  }

  test('a flag that is neither 0 nor 1 is reported', async () => {
    const r = await validate(FILE('\n  <mindwave_cyclic>yes</mindwave_cyclic>'), 'bad-flag')
    expect(r.ok).toBe(false)
    expect(r.issues.some((i) => i.code === 'cyclic-flag-invalid')).toBe(true)
  })

  test('with the wrap off, a non-terminal tail entry is reported', async () => {
    const xml = FILE('\n  <mindwave_cyclic>0</mindwave_cyclic>').replace(
      '<entry duration="0" basefreq="300"', '<entry duration="5" basefreq="300"')
    const r = await validate(xml, 'fat-tail')
    expect(r.issues.some((i) => i.code === 'noncyclic-tail-not-terminal')).toBe(true)
  })

  test('the same non-terminal tail is fine while the schedule is cyclic', async () => {
    const xml = FILE('').replace('<entry duration="0" basefreq="300"', '<entry duration="5" basefreq="300"')
    const r = await validate(xml, 'fat-tail-cyclic')
    expect(r.issues.some((i) => i.code === 'noncyclic-tail-not-terminal')).toBe(false)
  })

  test('a correct non-cyclic file passes', async () => {
    const r = await validate(FILE('\n  <mindwave_cyclic>0</mindwave_cyclic>'), 'good-off')
    expect(r.ok).toBe(true)
  })
})
