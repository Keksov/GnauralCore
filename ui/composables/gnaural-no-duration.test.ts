// NP1.5 (new-project, NP-D19 + NP-D20; владелец 2026-09-16: «Пустой голос не должен ронять движок.
// Нужно править pascal исходники в этом плане»). Замки на движок — через ЖИВОЙ Gnaural.exe, как
// gtrack-xml.test.ts и gnaural-validate-strict.test.ts: правила живут в FPC-исходниках
// (cli/core/GnauralSynth.pas, GnauralSchedule.pas, GnauralApp.pas), там их и проверяем.
//
// ЧТО БЫЛО ДО ПРАВКИ (замер на сборке HEAD 488b116 перед NP1.5, эта же фикстура):
//   * голос с 0 entries -> `ERROR: Voice entry index out of range: 0`, exit 1, wav = 44 байта
//     (один заголовок): getEntry(0) звал периодический апдейт, и падал ВЕСЬ рендер файла;
//   * голос с одним entry duration="0" -> exit 0, wav = 16 428 байт вместо 8 831 020: absoluteEnd
//     у такого голоса равен нулю, и первый же тик объявлял расписание законченным.
// Оба числа воспроизводимы: достаточно откатить cli/core и пересобрать build_x64.bat.
//
// Нет exe — файл красный (один падающий тест); громкий пропуск — только по GNAURAL_EXE_LOCKS=skip (GCY-D34).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { gnauralExeLocksEnabled } from '../../server/gnaural-exe-locks'
import { resolveGnauralExecutablePath } from '../../server/gnaural-path'

const EXE = resolveGnauralExecutablePath().gnauralExePath
const HAS_EXE = gnauralExeLocksEnabled('gnaural-no-duration.test.ts')

const SAMPLE_RATE = 44100
const WAV_HEADER_BYTES = 44
const BYTES_PER_FRAME = 4 // 16-bit stereo

/** Ни один рендер здесь не длиннее секунды работы; всё, что висит дольше, — это дефект, а не медленная машина. */
const RENDER_TIMEOUT_MS = 60_000

// --- фикстуры -----------------------------------------------------------------------------------

/** Обычный голос: 10 + 40 = 50 с. Он один владеет временем в смешанных расписаниях ниже. */
const NORMAL_VOICE = `  <voice>
    <id>2</id>
    <type>0</type>
    <description>carrier50</description>
    <voice_mute>0</voice_mute>
    <voice_mono>0</voice_mono>
    <entries>
      <entry duration="10" basefreq="200" beatfreq="10" volume_left="0.50" volume_right="0.50"/>
      <entry duration="40" basefreq="220" beatfreq="8" volume_left="0.60" volume_right="0.60"/>
    </entries>
  </voice>`

/** NP-D19: ноль entries. Ровно то, что пишет редактор, опустошив голос (`<entries></entries>`). */
const EMPTY_VOICE = `  <voice>
    <id>1</id>
    <type>0</type>
    <description>empty</description>
    <voice_mute>0</voice_mute>
    <voice_mono>0</voice_mono>
    <entries></entries>
  </voice>`

/** NP-D19: одна точка = один entry с duration="0". С NP1.6 редактор пишет такой голос сам (NP-D21,
 *  в обеих обёртках), но фикстура намеренно осталась XML-ом: замок на ДВИЖОК не должен зависеть от
 *  того, что сериализует TS-сторона, иначе её правка молча перестанет проверять движок (NP-D18:
 *  protocol.ts и сериализацию NP1.5 этот файл не трогает). Форму писателя запирает gtrack-xml. */
const FLAT_VOICE = `  <voice>
    <id>1</id>
    <type>0</type>
    <description>flat</description>
    <voice_mute>0</voice_mute>
    <voice_mono>0</voice_mono>
    <entries>
      <entry duration="0" basefreq="300" beatfreq="6" volume_left="0.40" volume_right="0.40"/>
    </entries>
  </voice>`

const schedule = (aVoices: readonly string[], aTitle = 'NP15'): string =>
  `<?xml version="1.0" encoding="UTF-8"?>
<gnaural>
  <title>${aTitle}</title>
  <loops>1</loops>
  <overallvolume_left>0.85</overallvolume_left>
  <overallvolume_right>0.85</overallvolume_right>
  <stereoswap>0</stereoswap>
${aVoices.join('\n')}
</gnaural>
`

/** Контроль «файл без коротких голосов» — тот же STANDARD_XML, что в gtrack-xml.test.ts:
 *  binaural 8+12+20 = 40 с и pink noise 10+40 = 50 с. С NP-D40 (NP7.12) конец расписания даёт
 *  ДЛИННЫЙ из них (50 с), а binaural после 40-й секунды молчит; до NP-D40 конец давал короткий.
 *  «Коротких» в смысле NP-D19 (пустых, одноточечных) в нём нет ни одного. */
const CONTROL_XML = `<?xml version="1.0" encoding="UTF-8"?>
<!-- keep me: a comment that must survive the patch -->
<gnaural>
  <title>RT Test</title>
  <author>test</author>
  <schedule_description>round-trip</schedule_description>
  <loops>1</loops>
  <overallvolume_left>0.85</overallvolume_left>
  <overallvolume_right>0.85</overallvolume_right>
  <stereoswap>0</stereoswap>
  <voice>
    <id>1</id>
    <type>0</type>
    <description>carrier</description>
    <voice_mute>0</voice_mute>
    <voice_mono>0</voice_mono>
    <mindwave_unknown_field>preserve-me</mindwave_unknown_field>
    <mindwave_color>#88c0d0</mindwave_color>
    <entries>
      <entry duration="8" basefreq="144" beatfreq="24" volume_left="0.00" volume_right="0.00"/>
      <entry duration="12" basefreq="144" beatfreq="22" volume_left="0.45" volume_right="0.45"/>
      <entry duration="20" basefreq="140" beatfreq="18" volume_left="0.55" volume_right="0.55"/>
    </entries>
  </voice>
  <voice>
    <id>2</id>
    <type>1</type>
    <description>noise</description>
    <voice_mute>0</voice_mute>
    <voice_mono>1</voice_mono>
    <mindwave_color>#4c566a</mindwave_color>
    <entries>
      <entry duration="10" basefreq="0" beatfreq="0" volume_left="0.00" volume_right="0.00"/>
      <entry duration="40" basefreq="0" beatfreq="0" volume_left="0.12" volume_right="0.12"/>
    </entries>
  </voice>
</gnaural>
`

/** ЗОЛОТОЕ ЗНАЧЕНИЕ. sha256 wav-рендера CONTROL_XML. Снято сборкой из cli/core НА HEAD ПЕРЕД
 *  NP1.5 (GnauralCore 488b116, cli/ 538af72) 2026-09-16 и ПЕРЕСНЯТО 2026-09-24 сборкой NP7.12: голоса
 *  этого файла разной длины, и по решению владельца NP-D40 его звук изменился намеренно (прежнее
 *  значение 14f9d9a8… — рендер, оборванный на 40-й секунде). Правило NP-D40 само запирается в
 *  server/gnaural-longest-voice-end.test.ts; здесь — только «NP1.5 не задел обычное расписание».
 *  Золотое значение — единственная форма, в которой «байт в байт как до правки» вообще выразима
 *  внутри набора: старого exe у теста нет. Красный
 *  здесь значит, что правка задела рендер обычного расписания; проверять по одному лишь согласию
 *  путей между собой было бы недостаточно — они могли сдвинуться вместе.
 *  Рендер CONTROL_XML от числа потоков не зависит: pink noise не проходит canRenderParallel, так
 *  что путь всегда последовательный. */
const CONTROL_SHA256 = '0f56e6a333f04e3a493eaa46a170c68fdedecf133cb074ad1dfaf33d02acdf4c'

// --- оснастка -----------------------------------------------------------------------------------

let dir = ''
let seq = 0
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gnaural-nodur-')) })
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

function writeSchedule(aXml: string): string {
  const filePath = join(dir, `case-${seq += 1}.gnaural`)
  writeFileSync(filePath, aXml)
  return filePath
}

interface RunResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly outPath: string
  readonly exists: boolean
  readonly bytes: number
  readonly frames: number
  readonly data: Buffer
}

function render(aXml: string, aExtraArgs: readonly string[] = [], aExt = '.wav'): RunResult {
  const schedulePath = writeSchedule(aXml)
  const outPath = join(dir, `out-${seq}${aExt}`)
  const proc = Bun.spawnSync([EXE, schedulePath, '-o', outPath, ...aExtraArgs], {
    cwd: dirname(EXE),
    timeout: RENDER_TIMEOUT_MS,
  })
  if (proc.exitedDueToTimeout === true) {
    throw new Error(`render did not finish in ${RENDER_TIMEOUT_MS} ms: ${schedulePath}`)
  }
  const exists = existsSync(outPath)
  const data = exists ? readFileSync(outPath) : Buffer.alloc(0)
  return {
    exitCode: proc.exitCode ?? -1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    outPath,
    exists,
    bytes: data.length,
    frames: exists ? (data.length - WAV_HEADER_BYTES) / BYTES_PER_FRAME : 0,
    data,
  }
}

function cli(aArgs: readonly string[]): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync([EXE, ...aArgs], { cwd: dirname(EXE), timeout: RENDER_TIMEOUT_MS })
  if (proc.exitedDueToTimeout === true) throw new Error(`gnaural did not finish: ${aArgs.join(' ')}`)
  return { exitCode: proc.exitCode ?? -1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() }
}

const sha256 = (aData: Buffer): string => createHash('sha256').update(aData).digest('hex')

/** Эталон «то же расписание БЕЗ спорного голоса» нужен трём замкам; 50 секунд рендера считаются
 *  один раз на набор. Процесс каждый раз новый, так что общего состояния это не заводит. */
let normalOnlyMemo: RunResult | null = null
function normalOnly(): RunResult {
  if (normalOnlyMemo === null) normalOnlyMemo = render(schedule([NORMAL_VOICE]))
  return normalOnlyMemo
}

/** Рендер 50-секундного расписания на этой машине занимает около секунды; пятисекундный умолчательный
 *  срок bun test на замок с двумя такими рендерами не рассчитан. */
const RENDER_TEST_TIMEOUT_MS = 120_000

/** NP7.8: срок ОСТАЛЬНЫХ тестов с exe — у каждого теста файла он теперь явный. Работы в них на
 *  десятки миллисекунд (замер 2026-09-27 на простой машине: 15–360 мс на тест), но каждый — это
 *  запуск процессов, и 2026-09-26 в полном `bun test ui` тест «--fallback-duration отвергается…»
 *  (четыре запуска exe) упал по умолчательным 5 с bun: время ушло не на работу, а на запуск
 *  процессов под нагрузкой. Граница — та же, что у одного вызова exe (RENDER_TIMEOUT_MS): дольше
 *  висит только дефект, а не медленная машина. */
const EXE_TEST_TIMEOUT_MS = RENDER_TIMEOUT_MS

/** Среднеквадратичная РАЗНИЦА двух рендеров на окне кадров. Разность и есть вклад голоса, которым
 *  расписания отличаются: до ограничителя сумма голосов линейна, а равномерность измеренных чисел
 *  ниже сама подтверждает, что ограничитель не сработал. */
function diffRms(aA: Buffer, aB: Buffer, aFrom: number, aTo: number): number {
  let sum = 0
  let count = 0
  for (let frame = aFrom; frame < aTo; frame += 1) {
    for (let channel = 0; channel < 2; channel += 1) {
      const offset = WAV_HEADER_BYTES + frame * BYTES_PER_FRAME + channel * 2
      const delta = aA.readInt16LE(offset) - aB.readInt16LE(offset)
      sum += delta * delta
      count += 1
    }
  }
  return Math.sqrt(sum / count)
}

// --- замки --------------------------------------------------------------------------------------

describe.if(HAS_EXE)('NP-D19: голос без сегментов не кончает расписание (движок, Gnaural.exe)', () => {
  test('голос с 0 entries МОЛЧИТ: длина полная, и звук байт в байт тот же, что без этого голоса', () => {
    const withEmpty = render(schedule([EMPTY_VOICE, NORMAL_VOICE]))
    const without = normalOnly()

    // До NP1.5 здесь было exit 1 и 44 байта — рендер ВСЕГО файла обрывался на getEntry(0).
    expect(withEmpty.exitCode).toBe(0)
    expect(withEmpty.stderr).toBe('')
    // Полная длина — её задаёт единственный голос с длительностью (50 с + хвост последнего куска).
    expect(withEmpty.frames).toBe(without.frames)
    expect(withEmpty.frames).toBeGreaterThan(50 * SAMPLE_RATE)

    // «Молчит» здесь не оценочное суждение, а точное: пустой голос не добавил В СУММУ ничего, и
    // поток байтов совпал с рендером расписания, где его нет вовсе. Слабее (RMS «около нуля»)
    // формулировать незачем — равенство достижимо и достигнуто.
    expect(sha256(withEmpty.data)).toBe(sha256(without.data))
  }, RENDER_TEST_TIMEOUT_MS)

  test('голос с одним entry duration="0" держит РОВНЫЙ ТОН всю запись, а не обрывает её', () => {
    const withFlat = render(schedule([FLAT_VOICE, NORMAL_VOICE]))
    const without = normalOnly()

    // До NP1.5: 16 428 байт вместо 8 831 020 — absoluteEnd одноточечного голоса равен нулю.
    expect(withFlat.exitCode).toBe(0)
    expect(withFlat.frames).toBe(without.frames)

    // Что именно значит «ровный тон», и почему критерий проверяем: разность двух рендеров — это
    // ровно вклад одноточечного голоса. Меряем её RMS по пяти равным окнам ВНУТРИ расписания (до
    // 50-й секунды; после конца оба файла — тишина дополненного куска, и окно там ничего не
    // говорит о голосе). Ровный тон обязан дать (1) вклад заметно больше нуля в КАЖДОМ окне —
    // иначе голос где-то замолчал, и (2) одинаковый вклад во всех окнах — иначе это не «держит
    // значения первого entry», а какая-то интерполяция. Порог 2 % взят с запасом к измеренному
    // разбросу (кванты 16-битного округления), но НЕ подогнан: у затухающего или обрывающегося
    // голоса разница между окнами была бы кратной, а не процентной.
    const endFrame = 50 * SAMPLE_RATE
    const window = Math.floor(endFrame / 5)
    const perWindow = [0, 1, 2, 3, 4].map((i) => diffRms(withFlat.data, without.data, i * window, (i + 1) * window))
    for (const rms of perWindow) expect(rms).toBeGreaterThan(100)
    expect(Math.max(...perWindow) / Math.min(...perWindow)).toBeLessThan(1.02)

    // И отдельно — самый хвост расписания: до правки его не существовало вовсе.
    expect(diffRms(withFlat.data, without.data, endFrame - SAMPLE_RATE, endFrame)).toBeGreaterThan(100)
  }, RENDER_TEST_TIMEOUT_MS)

  test('--validate-strict: <entries></entries> — законный голос, `no-entry` больше нет', () => {
    const filePath = writeSchedule(schedule([EMPTY_VOICE, NORMAL_VOICE]))
    const result = cli(['--validate-strict', filePath])
    expect(result.exitCode).toBe(0)
    const report = JSON.parse(result.stdout) as { ok: boolean; issues: { code: string }[] }
    expect(report.ok).toBe(true)
    expect(report.issues).toEqual([])
  }, EXE_TEST_TIMEOUT_MS)

  test('--dump-schedule отдаёт одноточечный голос как есть, и 0 у расписания без длительности', () => {
    const filePath = writeSchedule(schedule([FLAT_VOICE], 'NP15 no duration'))
    const result = cli(['--dump-schedule', filePath])
    expect(result.exitCode).toBe(0)
    const dump = JSON.parse(result.stdout) as {
      totalTimeSec: number
      voices: { entryCount: number; totalDurationSec: number; entries: { durationSec: number }[] }[]
    }
    expect(dump.voices[0]!.entryCount).toBe(1)
    expect(dump.voices[0]!.totalDurationSec).toBe(0)
    expect(dump.voices[0]!.entries[0]!.durationSec).toBe(0)
    // 0 — честный ответ, а не пропуск: расписанию, у которого нет конца, дамп его не выдумывает.
    expect(dump.totalTimeSec).toBe(0)
  }, EXE_TEST_TIMEOUT_MS)
})

describe.if(HAS_EXE)('NP-D20: расписание без длительности — -o требует флаг (движок, Gnaural.exe)', () => {
  const NO_DURATION_CASES: readonly (readonly [string, string])[] = [
    ['единственный голос — одноточечный', schedule([FLAT_VOICE], 'NP15 flat only')],
    ['единственный голос — пустой', schedule([EMPTY_VOICE], 'NP15 empty only')],
    ['голосов нет вовсе (noname после удаления последнего)', schedule([], 'noname')],
  ]

  for (const [label, xml] of NO_DURATION_CASES) {
    test(`без флага -o ОТКАЗЫВАЕТ и файла не создаёт: ${label}`, () => {
      const result = render(xml)
      expect(result.exitCode).not.toBe(0)
      // Пустой файл — худший из возможных ответов: он выглядит как удавшийся экспорт.
      expect(result.exists).toBe(false)
      // В сообщении должно быть ИМЯ флага: оно и есть указание, что делать дальше.
      expect(result.stderr).toContain('--fallback-duration')
    }, EXE_TEST_TIMEOUT_MS)
  }

  // Две разные длины — чтобы зелёное не могло объясняться константой в Pascal: число приходит
  // только из флага (значение — длительность из Настроек «Новый проект», NP-D16).
  for (const seconds of [3, 7]) {
    test(`--fallback-duration ${seconds} рендерит РОВНО ${seconds} × 44100 кадров`, () => {
      const result = render(schedule([FLAT_VOICE], 'NP15 flat only'), ['--fallback-duration', String(seconds)])
      expect(result.exitCode).toBe(0)
      expect(result.stderr).toBe('')
      expect(result.frames).toBe(seconds * SAMPLE_RATE)
    }, EXE_TEST_TIMEOUT_MS)
  }

  test('расписание БЕЗ голосов с флагом рендерится ровно на заказанную длину', () => {
    const result = render(schedule([], 'noname'), ['--fallback-duration', '2'])
    expect(result.exitCode).toBe(0)
    expect(result.frames).toBe(2 * SAMPLE_RATE)
  }, EXE_TEST_TIMEOUT_MS)

  test('расписание С длительностью флаг ИГНОРИРУЕТ (предупреждая) — рендер не меняется ни на байт', () => {
    // Смысл игнорирования: сервер (NP2.5) сможет подставлять флаг во ВСЕ вызовы -o, не зная
    // заранее, кончается ли расписание. Отказ здесь требовал бы от вызывающей стороны знания,
    // ради которого движок и запускают.
    const withFlag = render(schedule([NORMAL_VOICE]), ['--fallback-duration', '3'])
    const without = normalOnly()
    expect(withFlag.exitCode).toBe(0)
    expect(withFlag.stderr).toContain('WARNING')
    expect(withFlag.stderr).toContain('--fallback-duration')
    expect(sha256(withFlag.data)).toBe(sha256(without.data))
  }, RENDER_TEST_TIMEOUT_MS)

  test('--range на таком расписании отказывает кодом 2 — склеивать не во что', () => {
    // Код 2 у --range уже значит «это расписание ранжированный рендер не берёт, перезапусти без
    // --range» (IR2.1). Новый случай попадает в тот же язык, а не заводит свой.
    const result = render(schedule([FLAT_VOICE], 'NP15 flat only'), [
      '--range', '0', '1', '--fallback-duration', '3',
    ])
    expect(result.exitCode).toBe(2)
    expect(result.exists).toBe(false)
    expect(result.stderr).toContain('--range')
  }, EXE_TEST_TIMEOUT_MS)

  test('--fallback-duration отвергается там, где рендера нет: --server / --dump-schedule / --validate-strict / без -o', () => {
    const filePath = writeSchedule(schedule([FLAT_VOICE]))
    for (const args of [
      ['--server', '--fallback-duration', '3'],
      ['--dump-schedule', filePath, '--fallback-duration', '3'],
      ['--validate-strict', filePath, '--fallback-duration', '3'],
      [filePath, '--fallback-duration', '3'],
    ]) {
      const result = cli(args)
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('--fallback-duration')
    }
  }, EXE_TEST_TIMEOUT_MS)

  test('нечисло и неположительное значение флага отвергаются на разборе', () => {
    const filePath = writeSchedule(schedule([FLAT_VOICE]))
    const outPath = join(dir, 'never.wav')
    for (const value of ['abc', '0', '-1']) {
      const result = cli([filePath, '-o', outPath, '--fallback-duration', value])
      expect(result.exitCode).toBe(1)
      expect(existsSync(outPath)).toBe(false)
    }
  }, EXE_TEST_TIMEOUT_MS)
})

describe.if(HAS_EXE)('NP1.5: обычное расписание рендерится как прежде', () => {
  test('файл без пустых и одноточечных голосов — sha256 совпадает с рендером ДО правки', () => {
    const result = render(CONTROL_XML)
    expect(result.exitCode).toBe(0)
    expect(sha256(result.data)).toBe(CONTROL_SHA256)
  }, RENDER_TEST_TIMEOUT_MS)
})
