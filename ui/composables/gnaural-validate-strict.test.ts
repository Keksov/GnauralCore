// track-editor TE5.5 (owner 2026-07-31: «Добавь --validate-strict в gnaural»): the strict rules live
// in the FPC source now (cli/core/GnauralValidate.pas), so they are tested where they live — by driving
// the real binary, the way gtrack-xml.test.ts already drives --dump-schedule.
//
// Skipped when the exe is absent (a checkout without a build), exactly like that suite.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const EXE = resolve(import.meta.dir, '..', '..', 'cli', 'build', 'x64', 'Gnaural.exe')
const HAS_EXE = existsSync(EXE)

interface StrictIssue {
  readonly voiceId: number
  readonly entryIndex: number
  readonly code: string
  readonly attr?: string
  readonly value?: string
  readonly declared?: number
  readonly actual?: number
}

const VOICE = (entries: string, extra = ''): string => `<?xml version="1.0" encoding="UTF-8"?>
<gnaural>
  <title>strict</title>
  <loops>1</loops>
  <voice>
    <description>v</description>
    <id>0</id>
    <type>0</type>
    ${extra}
    <entries>
${entries}
    </entries>
  </voice>
</gnaural>
`

const ENTRY = '      <entry duration="1" basefreq="220" beatfreq="10" volume_left="0.5" volume_right="0.5"/>'

describe.if(HAS_EXE)('gnaural --validate-strict (TE5.5)', () => {
  let dir = ''

  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gnaural-strict-')) })
  afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

  let seq = 0
  function validate(xml: string): { ok: boolean; issues: StrictIssue[]; stderr: string; exitCode: number } {
    const filePath = join(dir, `case-${seq += 1}.gnaural`)
    writeFileSync(filePath, xml)
    const proc = Bun.spawnSync([EXE, '--validate-strict', filePath], { cwd: dirname(EXE) })
    const stdout = proc.stdout.toString().trim()
    const parsed = stdout === '' ? { ok: false, issues: [] } : JSON.parse(stdout) as { ok: boolean; issues: StrictIssue[] }
    return { ...parsed, stderr: proc.stderr.toString(), exitCode: proc.exitCode ?? -1 }
  }

  test('a well-formed voice passes', () => {
    const result = validate(VOICE([ENTRY, ENTRY].join('\n')))
    expect(result.exitCode).toBe(0)
    expect(result.ok).toBe(true)
    expect(result.issues).toEqual([])
  })

  // The owner's headline rule: «entrycount должен соответствовать реальному числу записей entry».
  test('entrycount that disagrees with the entries is reported with both numbers', () => {
    const result = validate(VOICE([ENTRY, ENTRY].join('\n'), '<entrycount>36</entrycount>'))
    expect(result.ok).toBe(false)
    const issue = result.issues.find((i) => i.code === 'entrycount-mismatch')
    expect(issue).toBeDefined()
    expect(issue!.declared).toBe(36)
    expect(issue!.actual).toBe(2)
    expect(issue!.voiceId).toBe(0)
  })

  test('an absent entrycount is fine — the editor generates it', () => {
    expect(validate(VOICE([ENTRY, ENTRY].join('\n'))).ok).toBe(true)
  })

  test('a value that is not a number is reported with the attribute and the text', () => {
    const result = validate(VOICE(ENTRY.replace('basefreq="220"', 'basefreq="abc"')))
    const issue = result.issues.find((i) => i.code === 'attr-not-a-number')
    expect(issue).toMatchObject({ voiceId: 0, entryIndex: 0, attr: 'basefreq', value: 'abc' })
  })

  test('values follow the range the editor uses for the same fields', () => {
    const codes = (xml: string): string[] => validate(xml).issues.map((i) => i.code)
    expect(codes(VOICE(ENTRY.replace('duration="1"', 'duration="-5"')))).toContain('below-minimum')
    expect(codes(VOICE(ENTRY.replace('basefreq="220"', 'basefreq="-1"')))).toContain('below-minimum')
    expect(codes(VOICE(ENTRY.replace('volume_left="0.5"', 'volume_left="3"')))).toContain('above-maximum')
    expect(codes(VOICE(ENTRY.replace('volume_right="0.5"', 'volume_right="-0.1"')))).toContain('below-minimum')
  })

  test('a missing required attribute is reported — Gnaural would have read it as 0', () => {
    const result = validate(VOICE(ENTRY.replace(' basefreq="220"', '')))
    expect(result.issues.find((i) => i.code === 'attr-missing')?.attr).toBe('basefreq')
  })

  test('an entry index addresses the offending entry, and the caller maps it to a line', () => {
    const bad = ENTRY.replace('duration="1"', 'duration="-1"')
    const result = validate(VOICE([ENTRY, bad, ENTRY].join('\n')))
    expect(result.issues.find((i) => i.code === 'below-minimum')?.entryIndex).toBe(1)
  })

  // NP-D19 (new-project, owner 2026-09-16: «Пустой голос не должен ронять движок»): a voice with
  // no <entry> at all used to be the finding `no-entry`. It is a legitimate state now — the state a
  // new project starts from — and the synth keeps such a voice silent instead of failing on it, so
  // the strict pass has nothing to report. This pair pins BOTH halves, because they are different
  // things and only one of them changed.
  test('NP-D19: a voice with no entries at all is accepted — empty is legal, not a finding', () => {
    const result = validate(VOICE(''))
    expect(result.exitCode).toBe(0)
    expect(result.ok).toBe(true)
    expect(result.issues).toEqual([])
  })

  test('a voice with no <entries> TAG is still reported — that is broken markup, not an empty voice', () => {
    const noEntriesTag = `<?xml version="1.0" encoding="UTF-8"?>
<gnaural>
  <title>strict</title>
  <loops>1</loops>
  <voice>
    <description>v</description>
    <id>0</id>
    <type>0</type>
  </voice>
</gnaural>
`
    const result = validate(noEntriesTag)
    expect(result.ok).toBe(false)
    expect(result.issues.map((i) => i.code)).toContain('no-entries')
  })

  // A generator entry carries entirely different attributes; its contents are the generator's business.
  test('a preparse entry is left alone', () => {
    const generator = '      <entry type="preparse" generator="circle.exe" steps="60" duration="60"/>'
    expect(validate(VOICE(generator)).ok).toBe(true)
  })

  test('malformed XML is NOT an issue list — it is the reader\'s own error, with a line', () => {
    const result = validate(VOICE([ENTRY, ENTRY].join('\n')).replace('</type>', '</typ'))
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('line')
    expect(result.issues).toEqual([])
  })
})
