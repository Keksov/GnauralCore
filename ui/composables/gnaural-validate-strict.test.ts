// track-editor TE5.5 (owner 2026-07-31: «Добавь --validate-strict в gnaural»): the strict rules live
// in the FPC source now (cli/core/GnauralValidate.pas), so they are tested where they live — by driving
// the real binary, the way gtrack-xml.test.ts already drives --dump-schedule.
//
// Without the exe the file is red (one failing test); GNAURAL_EXE_LOCKS=skip makes it a loud skip (GCY-D34).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { gnauralExeLocksEnabled } from '../../server/gnaural-exe-locks'
import { resolveGnauralExecutablePath } from '../../server/gnaural-path'

const EXE = resolveGnauralExecutablePath().gnauralExePath
const HAS_EXE = gnauralExeLocksEnabled('gnaural-validate-strict.test.ts')

/** NP7.8: явный срок каждого теста с exe — та же граница, что у соседних exe-наборов
 *  (gnaural-no-duration, gnaural-cyclic, server/gnaural-rand-jump: 60 с на вызов движка). Работы
 *  в этих тестах на десятки–сотни миллисекунд, но каждый — это запуск процессов, а под нагрузкой
 *  полного прогона запуск стоит секунды: соседний тест того же рода (gnaural-no-duration, четыре
 *  запуска) 2026-09-26 в полном `bun test ui` упал по умолчательным 5 с bun. Граница — отказ, а не
 *  ожидание: дольше висит только дефект, а не медленная машина. */
const EXE_TEST_TIMEOUT_MS = 60_000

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
  }, EXE_TEST_TIMEOUT_MS)

  // The owner's headline rule: «entrycount должен соответствовать реальному числу записей entry».
  test('entrycount that disagrees with the entries is reported with both numbers', () => {
    const result = validate(VOICE([ENTRY, ENTRY].join('\n'), '<entrycount>36</entrycount>'))
    expect(result.ok).toBe(false)
    const issue = result.issues.find((i) => i.code === 'entrycount-mismatch')
    expect(issue).toBeDefined()
    expect(issue!.declared).toBe(36)
    expect(issue!.actual).toBe(2)
    expect(issue!.voiceId).toBe(0)
  }, EXE_TEST_TIMEOUT_MS)

  test('an absent entrycount is fine — the editor generates it', () => {
    expect(validate(VOICE([ENTRY, ENTRY].join('\n'))).ok).toBe(true)
  }, EXE_TEST_TIMEOUT_MS)

  test('a value that is not a number is reported with the attribute and the text', () => {
    const result = validate(VOICE(ENTRY.replace('basefreq="220"', 'basefreq="abc"')))
    const issue = result.issues.find((i) => i.code === 'attr-not-a-number')
    expect(issue).toMatchObject({ voiceId: 0, entryIndex: 0, attr: 'basefreq', value: 'abc' })
  }, EXE_TEST_TIMEOUT_MS)

  test('values follow the range the editor uses for the same fields', () => {
    const codes = (xml: string): string[] => validate(xml).issues.map((i) => i.code)
    expect(codes(VOICE(ENTRY.replace('duration="1"', 'duration="-5"')))).toContain('below-minimum')
    expect(codes(VOICE(ENTRY.replace('basefreq="220"', 'basefreq="-1"')))).toContain('below-minimum')
    expect(codes(VOICE(ENTRY.replace('volume_left="0.5"', 'volume_left="3"')))).toContain('above-maximum')
    expect(codes(VOICE(ENTRY.replace('volume_right="0.5"', 'volume_right="-0.1"')))).toContain('below-minimum')
  }, EXE_TEST_TIMEOUT_MS)

  test('a missing required attribute is reported — Gnaural would have read it as 0', () => {
    const result = validate(VOICE(ENTRY.replace(' basefreq="220"', '')))
    expect(result.issues.find((i) => i.code === 'attr-missing')?.attr).toBe('basefreq')
  }, EXE_TEST_TIMEOUT_MS)

  test('an entry index addresses the offending entry, and the caller maps it to a line', () => {
    const bad = ENTRY.replace('duration="1"', 'duration="-1"')
    const result = validate(VOICE([ENTRY, bad, ENTRY].join('\n')))
    expect(result.issues.find((i) => i.code === 'below-minimum')?.entryIndex).toBe(1)
  }, EXE_TEST_TIMEOUT_MS)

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
  }, EXE_TEST_TIMEOUT_MS)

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
  }, EXE_TEST_TIMEOUT_MS)

  // A generator entry carries entirely different attributes; its contents are the generator's business.
  test('a preparse entry is left alone', () => {
    const generator = '      <entry type="preparse" generator="circle.exe" steps="60" duration="60"/>'
    expect(validate(VOICE(generator)).ok).toBe(true)
  }, EXE_TEST_TIMEOUT_MS)

  test('malformed XML is NOT an issue list — it is the reader\'s own error, with a line', () => {
    const result = validate(VOICE([ENTRY, ENTRY].join('\n')).replace('</type>', '</typ'))
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('line')
    expect(result.issues).toEqual([])
  }, EXE_TEST_TIMEOUT_MS)
})
