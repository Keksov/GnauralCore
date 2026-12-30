// ЗАМОК СООТВЕТСТВИЯ pcm-viz PCV1.3 (PCV-D4): МОДЕЛЬ ЗАПУСКОВ КЛИПА ПРОТИВ РЕНДЕРА САМОГО ДВИЖКА.
//
// Модель (pcm-clip-events.ts) повторяет правила движка в TS — сверять её с собственным пониманием
// бессмысленно. Здесь то же движение, что в продакшене (AGENTS.md, QA п. 8): настоящий Gnaural.exe
// рендерит ОДИН PCM-голос Forest (остальные приглушены) в файл без звукового устройства, а модель,
// получившая точки голоса из дампа того же движка (как редактор) и сводку клипа из той же серверной
// службы (clip-summary.ts), предсказывает слышимый RMS каждого ведра.
//
// СЕТКА СРАВНЕНИЯ. Вёдра рендера отсчитываются от точного кадра запуска S = Round(Σdur·44100)
// (GnauralSchedule.pas, calibrateVoice) — так они совпадают с вёдрами сводки клипа: движок кладёт в
// кадр f отсчёт клипа f − S. Сравниваются:
//   · ЗВУЧАЩИЕ вёдра b ≥ 1, целиком внутри звучания клипа. Ведро 0 исключено: движок переходит на новую
//     точку на первом апдейте ПОСЛЕ S (апдейт — раз в 16 кадров), и до 16 первых кадров там ещё хвост
//     прежнего клипа или тишина;
//   · ТИХИЕ вёдра — целиком после конца клипа (+16 кадров того же запаздывания) и до следующей точки, и
//     после конца голоса.
// ДОПУСК — выведен, не подобран. Рендер: x = round(c·v·m) (c — отсчёт клипа, v — громкость канала,
// ступенькой раз в 16 кадров, m — общая громкость расписания). Модель: rms_b(c)·v(t_центра)·m.
//   · квантование выхода — |e| ≤ ½ LSB на отсчёт, и вычитание среднего ведра норму не увеличивает:
//     вклад ≤ ½ LSB;
//   · громкость внутри ведра не постоянна: x − v̄·c·m = c·(v − v̄)·m, |v − v̄| ≤ Δv_ведра/2 + Δv_16
//     (наклон за ведро пополам плюс одна ступенька в 16 кадров) — вклад ≤ max|c|·(Δv/2 + Δv_16)·m, где
//     max|c| — сырые пики ведра из той же сводки;
//   · хранение RMS сводки во float32 — относительная 2⁻²³.
// ЛОВКОСТЬ ЗАМКА проверяется в нём же: та же сверка на модели со стартом, сдвинутым на одно ведро
// (50 мс), обязана провалиться на большинстве звучащих вёдер.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { AudioCacheManifest } from '../../server/audio-cache-manifest'
import { createAudioRenderer } from '../../server/audio-render'
import { createClipSummaryService } from '../../server/clip-summary'
import { gnauralExeLocksEnabled, ownerCorpusFile } from '../../server/gnaural-exe-locks'
import { resolveGnauralExecutablePath } from '../../server/gnaural-path'
import { writeScheduleWorkCopy } from '../../server/gnaural-schedule-refs'
import { applyVoiceMuteMap } from '../../server/gnaural-solo-render'
import { readWavDataRegion } from '../../server/wav-splice'
import { CLIP_SUMMARY_PEAK_STRIDE, type AudioClipSummary, type GnauralScheduleData, type GnauralScheduleVoice } from '../protocol'
import { segmentsToPoints } from './gtrack-model'
import { clipShapeFromSummary, pcmClipLaunches, pcmLevelAt, type PcmClipLaunch, type PcmClipShape } from './pcm-clip-events'

const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
const FOREST = ownerCorpusFile(
  'pcm-clip-events-engine.test.ts',
  resolve(import.meta.dir, '../../../MindWaveCore/uitest/corpus/forest/files/ForestMeditation/ForestMeditation.gnaural'),
)
const canRun = gnauralExeLocksEnabled('pcm-clip-events-engine.test.ts') && FOREST !== null

const FS = 44100
const LSB = 1 / 32768
const F32 = 2 ** -23
const UPDATE_FRAMES = 16 // BB_UPDATE_PERIOD, GnauralVoiceSynth.pas
/** Рендер 1500 с Forest и 30 сводок под нагрузкой полного прогона — граница отказа, а не ожидание. */
const TIMEOUT_MS = 180_000

/** Голоса замка: 21Nature — короткий клип (4,2 с), тишина в большинстве отрезков; 18Nature — обрезки
 *  (клип 75 с) и сильный сдвиг нуля (62 % энергии — проверка «слышимой» меры, п. 10 плана). */
const LOCK_CLIPS = ['21Nature.wav', '18Nature.wav'] as const

const spawnText = async (aArgs: readonly string[]): Promise<string> => {
  const child = Bun.spawn([gnauralExePath, ...aArgs], { cwd: gnauralCwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (code !== 0) throw new Error(`Gnaural ${aArgs[0]} exit ${code}: ${err.trim()}`)
  return out
}

/** `Round` Free Pascal — банковское округление: ровно половина идёт к чётному. Длительности файла с
 *  тремя знаками × 44100 дают ровно «.5» (в 18Nature — у точек 7, 10, 15, 17), и `Math.round` сдвинул
 *  бы сетку на кадр: на ведре с пиком 32767 это ~1 % RMS — так замок это и нашёл. */
const pascalRound = (aValue: number): number => {
  const floor = Math.floor(aValue)
  const fraction = aValue - floor
  if (fraction !== 0.5) return Math.round(aValue)
  return floor % 2 === 0 ? floor : floor + 1
}

/** Точные кадры начала отрезков голоса по длительностям файла — как calibrateVoice движка. */
const entryStartFrames = (aXml: string, aVoiceId: number): number[] => {
  const block = aXml.split('<voice>').slice(1).find((aBlock) => new RegExp(`<id>${aVoiceId}</id>`).test(aBlock))
  if (block === undefined) throw new Error(`голос ${aVoiceId} не найден в файле`)
  const durations = [...block.matchAll(/<entry duration="([^"]+)"/g)].map((m) => Number(m[1]))
  const starts: number[] = []
  let total = 0
  for (const d of durations) {
    starts.push(pascalRound(total * FS))
    total += d
  }
  starts.push(pascalRound(total * FS)) // конец голоса
  return starts
}

/** Слышимый RMS канала на кадрах [aFrom, aFrom + aCount) чередующегося стерео. */
const acRms = (aSamples: Int16Array, aFrom: number, aCount: number, aChannel: 0 | 1): number => {
  let sum = 0
  let sq = 0
  for (let f = aFrom; f < aFrom + aCount; f++) {
    const v = aSamples[f * 2 + aChannel]!
    sum += v
    sq += v * v
  }
  return Math.sqrt(Math.max(0, sq - (sum * sum) / aCount) / aCount) / 32768
}

interface Verdict {
  readonly sounding: number
  readonly silent: number
  readonly failures: readonly string[]
}

/** Сверка рендера одного голоса с моделью на выведенной сетке (см. шапку). */
const compare = (
  aRender: Int16Array,
  aStarts: readonly number[],
  aClipFrames: number,
  aShape: PcmClipShape,
  aLaunches: readonly PcmClipLaunch[],
  aMaster: { readonly l: number; readonly r: number },
): Verdict => {
  const bucketFrames = Math.round(aShape.bucketSec * FS)
  const failures: string[] = []
  let sounding = 0
  let silent = 0
  const renderFrames = aRender.length / 2
  const check = (aWhat: string, aChannel: 0 | 1, aFrom: number, aMeasured: number, aPredicted: number, aTol: number): void => {
    if (Math.abs(aMeasured - aPredicted) > aTol) {
      failures.push(`${aWhat} ch${aChannel} кадр ${aFrom}: рендер ${aMeasured.toExponential(4)}, модель ${aPredicted.toExponential(4)}, допуск ${aTol.toExponential(2)}`)
    }
  }
  for (let k = 0; k + 1 < aStarts.length; k++) {
    const s = aStarts[k]!
    const e = aStarts[k + 1]!
    if (e <= s) continue // нулевая точка — запуска нет, вёдер тоже
    const playEnd = s + Math.min(aClipFrames, e - s)
    const entrySec = (e - s) / FS
    for (let b = 1; s + (b + 1) * bucketFrames <= playEnd; b++) {
      const from = s + b * bucketFrames
      const tSec = (from + bucketFrames / 2) / FS
      const level = pcmLevelAt(aLaunches, aShape, tSec)
      const o = b * CLIP_SUMMARY_PEAK_STRIDE
      for (const ch of [0, 1] as const) {
        const launch = aLaunches.find((aL) => aL.pointIndex === k)
        const spread = launch === undefined ? 0 : Math.abs(ch === 0 ? launch.volLEnd - launch.volLStart : launch.volREnd - launch.volRStart)
        const dvBucket = (spread * bucketFrames) / FS / entrySec
        const dv16 = (spread * UPDATE_FRAMES) / FS / entrySec
        const maxAbs = Math.max(Math.abs(aShape.peaks[o + ch * 3]!), Math.abs(aShape.peaks[o + ch * 3 + 1]!))
        const master = ch === 0 ? aMaster.l : aMaster.r
        const predicted = (ch === 0 ? level.l : level.r) * master
        const tol = LSB / 2 + maxAbs * (dvBucket / 2 + dv16) * master + predicted * F32
        check(`звучит, точка ${k}, ведро ${b}`, ch, from, acRms(aRender, from, bucketFrames, ch), predicted, tol)
      }
      sounding++
    }
    // тишина после конца клипа (+ запаздывание перехода) и до следующей точки
    const quietFrom = playEnd + UPDATE_FRAMES
    for (let from = quietFrom; from + bucketFrames <= e; from += bucketFrames) {
      const tSec = (from + bucketFrames / 2) / FS
      const level = pcmLevelAt(aLaunches, aShape, tSec)
      for (const ch of [0, 1] as const) {
        check(`тихо, точка ${k}`, ch, from, acRms(aRender, from, bucketFrames, ch), ch === 0 ? level.l : level.r, LSB / 2)
      }
      silent++
    }
  }
  // после конца голоса
  const voiceEnd = aStarts[aStarts.length - 1]! + UPDATE_FRAMES
  for (let from = voiceEnd; from + bucketFrames <= renderFrames; from += bucketFrames * 20) {
    const level = pcmLevelAt(aLaunches, aShape, (from + bucketFrames / 2) / FS)
    for (const ch of [0, 1] as const) {
      check('после конца голоса', ch, from, acRms(aRender, from, bucketFrames, ch), ch === 0 ? level.l : level.r, LSB / 2)
    }
    silent++
  }
  return { sounding, silent, failures }
}

describe.if(canRun)('PCV1.3 модель запусков клипа против рендера движка (Forest)', () => {
  let dir = ''
  let schedule: GnauralScheduleData
  let xml = ''
  let summaries = new Map<string, AudioClipSummary>()

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'pcv13-engine-'))
    xml = readFileSync(FOREST!, 'utf8')
    const out = await spawnText(['--dump-schedule', FOREST!])
    schedule = JSON.parse(out.slice(out.indexOf('{'))) as GnauralScheduleData
    const manifest = new AudioCacheManifest(join(dir, 'm.json'), [join(dir, 'conv'), join(dir, 'clip')])
    const renderer = createAudioRenderer({
      gnauralExePath,
      gnauralCwd,
      audioRenderCacheDir: join(dir, 'render'),
      audioConversionCacheDir: join(dir, 'conv'),
      audioCacheManifest: manifest,
      projectVoiceMuteMap: async () => new Map(),
      projectTempDir: async () => null,
      fallbackDurationSec: () => null,
    })
    const service = createClipSummaryService({ cacheDir: join(dir, 'clip'), manifest, convert: (aPath) => renderer.convertAudioFile(aPath, 'wav') })
    summaries = new Map()
    for (const voice of schedule.voices.filter((aVoice) => aVoice.type === 'pcm')) {
      const answer = await service.get(voice.audioFilePath)
      if (!answer.ok) throw new Error(`сводка ${voice.audioFilePath}: ${answer.reason}`)
      summaries.set(voice.audioFilePath, answer)
    }
  }, TIMEOUT_MS)

  afterAll(() => {
    if (dir !== '') rmSync(dir, { recursive: true, force: true })
  })

  const pointsOf = (aVoice: GnauralScheduleVoice) => segmentsToPoints(aVoice.entries, schedule.cyclic ?? true)

  const renderSolo = async (aVoice: GnauralScheduleVoice): Promise<Int16Array> => {
    const solo = applyVoiceMuteMap(xml, new Map(schedule.voices.map((aV) => [aV.id, aV.id !== aVoice.id])))
    const work = await writeScheduleWorkCopy(FOREST!, solo, 'pcv13', async () => dir)
    const wav = join(dir, `solo-${aVoice.id}.wav`)
    await spawnText([work, '-o', wav])
    const { dataOffset, dataBytes } = await readWavDataRegion(wav)
    const bytes = readFileSync(wav)
    rmSync(wav, { force: true })
    return new Int16Array(bytes.buffer, bytes.byteOffset + dataOffset, Math.floor(dataBytes / 2))
  }

  for (const clip of LOCK_CLIPS) {
    test(`${clip}: звучащие и тихие вёдра рендера совпадают с моделью в выведенном допуске; сдвиг старта на ведро — провал`, async () => {
      const voice = schedule.voices.find((aVoice) => aVoice.audioFilePath.endsWith(`\\${clip}`))!
      expect(voice.type).toBe('pcm')
      expect(voice.muted).toBe(false)
      const summary = summaries.get(voice.audioFilePath)!
      const shape = clipShapeFromSummary(summary)
      const starts = entryStartFrames(xml, voice.id)
      // Точки из дампа (как у редактора) совпадают с точными кадрами в пределах округления дампа до мс.
      const points = pointsOf(voice)
      for (let k = 0; k < voice.entries.length; k++) {
        expect(Math.abs(points[k]!.timeSec - starts[k]! / FS)).toBeLessThanOrEqual(0.0005 + 0.5 / FS)
      }
      const launches = pcmClipLaunches(points, summary.durationSec)
      const render = await renderSolo(voice)
      const master = schedule.stereoSwap ? { l: schedule.overallVolR, r: schedule.overallVolL } : { l: schedule.overallVolL, r: schedule.overallVolR }

      const verdict = compare(render, starts, summary.frameCount, shape, launches, master)
      expect(verdict.failures.slice(0, 5)).toEqual([])
      // Замку есть что сверять: голос звучит и молчит на заметной доле вёдер.
      expect(verdict.sounding).toBeGreaterThan(20)
      expect(verdict.silent).toBeGreaterThan(20)

      const shifted = launches.map((aL) => ({ ...aL, startSec: aL.startSec + shape.bucketSec }))
      const sabotaged = compare(render, starts, summary.frameCount, shape, shifted, master)
      console.log(`  · PCV1.3 ${clip}: звучащих вёдер ${verdict.sounding}, тихих ${verdict.silent}, расхождений 0; модель со стартом +50 мс — ${sabotaged.failures.length} расхождений из ${2 * sabotaged.sounding + 2 * sabotaged.silent} проверок`)
      expect(sabotaged.failures.length).toBeGreaterThan(verdict.sounding) // больше половины из 2·sounding проверок
    }, TIMEOUT_MS)
  }

  test('число обрезок Forest по модели (клип длиннее своего отрезка) — в evidence PCV1.3', () => {
    const rows = schedule.voices
      .filter((aVoice) => aVoice.type === 'pcm')
      .map((aVoice) => {
        const launches = pcmClipLaunches(pointsOf(aVoice), summaries.get(aVoice.audioFilePath)!.durationSec)
        return { clip: aVoice.audioFilePath.split('\\').pop()!, launches: launches.length, truncated: launches.filter((aL) => aL.truncated).length }
      })
    const total = rows.reduce((aSum, aRow) => aSum + aRow.truncated, 0)
    console.log(`  · PCV1.3 Forest: обрезок ${total} из ${rows.reduce((aSum, aRow) => aSum + aRow.launches, 0)} запусков; ` +
      rows.filter((aRow) => aRow.truncated > 0).sort((a, b) => b.truncated - a.truncated).map((aRow) => `${aRow.clip} ${aRow.truncated}/${aRow.launches}`).join(', '))
    expect(rows.length).toBe(30)
    expect(total).toBeGreaterThan(0)
  })
})
