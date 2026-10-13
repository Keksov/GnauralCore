// journal-first JF6.1 (JF-D16, owner 2026-08-02, requirement 11): «давай введём атрибут
// "циклическое расписание" для всего расписания (по умолчанию on)… если он off, то последняя точка
// трактуется буквально».
//
// The rule lives in the FPC source (cli/core/GnauralSchedule.pas: calibrateVoice), so it is tested
// where it lives — by driving the real binary, like gtrack-xml.test.ts and gnaural-validate-strict.
// Without the exe the file is red (one failing test); GNAURAL_EXE_LOCKS=skip makes it a loud skip (GCY-D34).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { gnauralExeLocksEnabled } from '../../server/gnaural-exe-locks'
import { resolveGnauralExecutablePath } from '../../server/gnaural-path'
import type { GnauralScheduleData } from '../protocol'
import { GTrackModel } from './gtrack-model'
import { patchGnauralXml } from './gtrack-xml'

const EXE = resolveGnauralExecutablePath().gnauralExePath
const HAS_EXE = gnauralExeLocksEnabled('gnaural-cyclic.test.ts')

/** NP7.8: явный срок каждого теста с exe — по образцу соседних exe-наборов (gnaural-no-duration,
 *  server/gnaural-rand-jump: 60 с на вызов движка). Работы здесь на десятки миллисекунд (замер
 *  2026-09-27 на простой машине: 15–140 мс на тест), но каждый тест — это запуск одного-двух
 *  процессов, а под нагрузкой полного прогона запуск стоит секунды: соседний тест того же рода
 *  (gnaural-no-duration, четыре запуска) 2026-09-26 в полном `bun test ui` упал по умолчательным
 *  5 с bun. Граница — отказ, а не ожидание: дольше висит только дефект, а не медленная машина. */
const EXE_TEST_TIMEOUT_MS = 60_000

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
  }, EXE_TEST_TIMEOUT_MS)

  test('<mindwave_cyclic>1</> is the same as no tag at all', async () => {
    const on = await dump('\n  <mindwave_cyclic>1</mindwave_cyclic>', 'on')
    const plain = await dump('', 'plain2')
    expect(on.cyclic).toBeUndefined()
    expect(on).toEqual(plain)
  }, EXE_TEST_TIMEOUT_MS)

  test('<mindwave_cyclic>0</> makes the last point literal: the terminal entry is its own end', async () => {
    const d = await dump('\n  <mindwave_cyclic>0</mindwave_cyclic>', 'off')
    expect(d.cyclic).toBe(false)
    const e = d.voices[0]!.entries
    expect(e[2]!.baseFreqEnd).toBe(300) // its own start, NOT entry 0's 100 Hz
    expect(e[2]!.volLEnd).toBe(0)
    // and the segment before it still fades INTO those values — the point of the whole flag
    expect(e[1]!.volLStart).toBe(1)
    expect(e[1]!.volLEnd).toBe(0)
  }, EXE_TEST_TIMEOUT_MS)

  test('the flag changes nothing else about the dump', async () => {
    const off = await dump('\n  <mindwave_cyclic>0</mindwave_cyclic>', 'off2')
    const on = await dump('', 'on2')
    expect(off.voices[0]!.entries[0]).toEqual(on.voices[0]!.entries[0]) // only the tail differs
    expect(off.voices[0]!.entries.length).toBe(on.voices[0]!.entries.length)
  }, EXE_TEST_TIMEOUT_MS)
})

// JF6.2: the TS half. The point of the whole flag is that with the wrap OFF an edit to the LAST
// point survives the save — under the wrap it is silently replaced by the first point's values
// (JF7.6's mirrorCyclicTail, which is what the file itself does). Driven through the real pipeline:
// model -> patchGnauralXml -> Gnaural.exe -> model.
describe.if(HAS_EXE)('cyclic flag: model <-> file round trip (JF6.2)', () => {
  let dir = ''
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gnaural-cyclic-rt-')) })
  afterAll(() => { if (dir !== '') rmSync(dir, { recursive: true, force: true }) })

  const reload = async (xml: string, name: string): Promise<GTrackModel> => {
    const path = join(dir, `${name}.gnaural`)
    writeFileSync(path, xml)
    const child = Bun.spawn([EXE, '--dump-schedule', path], { stdout: 'pipe', stderr: 'pipe' })
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    if (code !== 0) throw new Error(`dump exit ${code}: ${err}`)
    return new GTrackModel(JSON.parse(out) as GnauralScheduleData)
  }

  test('under the WRAP an edit to the last point is lost — the reason the flag exists', async () => {
    const source = FILE('')
    const m = await reload(source, 'wrap-src')
    const voice = m.schedule.voices[0]!
    m.edit(() => m.setPointField(voice.id, voice.points.length - 1, 'volL', 0))
    const back = await reload(patchGnauralXml(source, m.schedule), 'wrap-out')
    const lastPoint = back.schedule.voices[0]!.points
    expect(lastPoint[lastPoint.length - 1]!.volL).toBe(1) // mirrored back to the first point's value
  }, EXE_TEST_TIMEOUT_MS)

  test('with the wrap OFF the same edit survives the file', async () => {
    const source = FILE('\n  <mindwave_cyclic>0</mindwave_cyclic>')
    const m = await reload(source, 'off-src')
    expect(m.schedule.cyclic).toBe(false)
    const voice = m.schedule.voices[0]!
    const lastIndex = voice.points.length - 1
    expect(voice.points[lastIndex]!.baseFreq).toBe(300) // the terminal entry IS the last point
    m.edit(() => m.setPointField(voice.id, lastIndex, 'volL', 0.25))

    const patched = patchGnauralXml(source, m.schedule)
    expect(patched).toContain('<mindwave_cyclic>0</mindwave_cyclic>')
    const back = await reload(patched, 'off-out')
    const points = back.schedule.voices[0]!.points
    expect(points.length).toBe(lastIndex + 1) // no ghost point appeared
    expect(points[lastIndex]!.volL).toBe(0.25)
    expect(back.currentSignature).toBe(m.currentSignature) // the round trip is exact
  }, EXE_TEST_TIMEOUT_MS)

  test('turning the wrap back ON removes the tag and re-mirrors the tail, in ONE undoable step', async () => {
    const m = await reload(FILE('\n  <mindwave_cyclic>0</mindwave_cyclic>'), 'flip-src')
    const before = m.currentSignature
    m.edit(() => m.setCyclic(true), 'cyclic')
    expect(m.schedule.cyclic).toBe(true)
    expect(m.historySteps.length).toBe(1)
    expect(m.historySteps[0]!.schedule).toEqual({ before: { cyclic: false }, after: { cyclic: true } })
    const points = m.schedule.voices[0]!.points
    expect(points[points.length - 1]!.baseFreq).toBe(points[0]!.baseFreq) // tail mirrored by the wrap
    expect(m.undo()).toBe(true)
    expect(m.schedule.cyclic).toBe(false)
    expect(m.currentSignature).toBe(before) // flag AND the values it overwrote come back together
  }, EXE_TEST_TIMEOUT_MS)

  test('the signature of a cyclic schedule does not move (compatibility)', async () => {
    const m = await reload(FILE(''), 'sig-cyclic')
    expect(m.currentSignature).not.toContain('"cyclic":') // as a KEY: the fixture's title is "cyclic"
    const off = await reload(FILE('\n  <mindwave_cyclic>0</mindwave_cyclic>'), 'sig-off')
    expect(off.currentSignature).toContain('"cyclic":false')
  }, EXE_TEST_TIMEOUT_MS)

  test('a file written with the wrap off and then flipped back on is vanilla again', async () => {
    const source = FILE('\n  <mindwave_cyclic>0</mindwave_cyclic>')
    const m = await reload(source, 'vanilla-src')
    m.edit(() => m.setCyclic(true), 'cyclic')
    const patched = patchGnauralXml(source, m.schedule)
    expect(patched).not.toContain('mindwave_cyclic')
    const back = await reload(patched, 'vanilla-out')
    expect(back.schedule.cyclic).toBe(true)
    expect(back.currentSignature).toBe(m.currentSignature)
  }, EXE_TEST_TIMEOUT_MS)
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
  }, EXE_TEST_TIMEOUT_MS)

  test('with the wrap off, a non-terminal tail entry is reported', async () => {
    const xml = FILE('\n  <mindwave_cyclic>0</mindwave_cyclic>').replace(
      '<entry duration="0" basefreq="300"', '<entry duration="5" basefreq="300"')
    const r = await validate(xml, 'fat-tail')
    expect(r.issues.some((i) => i.code === 'noncyclic-tail-not-terminal')).toBe(true)
  }, EXE_TEST_TIMEOUT_MS)

  test('the same non-terminal tail is fine while the schedule is cyclic', async () => {
    const xml = FILE('').replace('<entry duration="0" basefreq="300"', '<entry duration="5" basefreq="300"')
    const r = await validate(xml, 'fat-tail-cyclic')
    expect(r.issues.some((i) => i.code === 'noncyclic-tail-not-terminal')).toBe(false)
  }, EXE_TEST_TIMEOUT_MS)

  test('a correct non-cyclic file passes', async () => {
    const r = await validate(FILE('\n  <mindwave_cyclic>0</mindwave_cyclic>'), 'good-off')
    expect(r.ok).toBe(true)
  }, EXE_TEST_TIMEOUT_MS)
})
