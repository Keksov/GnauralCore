// ЗАМОК point-time-bound PTB1.2 (F-0121, PTB-D1/PTB-D3; владелец 2026-11-22: «Поле времени отказывает понятным
// текстом на значении, которое движок не посчитает», затем «27 ч, как в движке»).
//
// Три этажа:
//   * формула предела (voice-duration-limit.ts) и её СОГЛАСИЕ с движком — по исходнику GnauralSchedule.pas
//     (та же формула из тех же двух чисел) и по живому Gnaural.exe (число `max` находки voice-too-long равно
//     нашему, наибольшее время, которое принимает поле, движок принимает, следующая тысячная — нет);
//   * слой дорожек (applyPointEdit — форма точки, setPointTime — ячейка времени таблицы,
//     setMultiplePointValues — «Применить» таблицы): значение за пределом не меняет модель, не открывает
//     живую правку и не даёт шага журнала; пришедшее ПОСЛЕ законного промежуточного ввода («1.5e3» →
//     «1.5e31») возвращает модель к состоянию до ввода — живая правка считает от него (PCV-D18); значение
//     на пределе применяется как сегодня.
//
// ЧТО БЫЛО ДО ПРАВКИ: слой дорожек принимал любое конечное время — 1.5e31 из фазза (R-2026-11-22-01, T-05)
// уходило в модель, автозапись падала на движке и повторялась без конца.
//
// Слой дорожек — СВОЙ экземпляр в своём effectScope, как в live-field-edit.test.ts; пути файла нет — журнал
// на сервер и запись файла здесь не участвуют.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import { gnauralExeLocksEnabled } from '../../server/gnaural-exe-locks'
import { resolveGnauralExecutablePath } from '../../server/gnaural-path'
import type { GnauralScheduleData, GnauralScheduleEntry } from '../protocol'
import { useGtrackLanes } from './use-gtrack-lanes'
import {
  GNAURAL_MAX_POINT_TIME_SEC,
  GNAURAL_MAX_VOICE_DURATION_SEC,
  GNAURAL_MAX_VOICE_SAMPLES,
  GNAURAL_SAMPLE_RATE,
  pointTimeOverEngineLimit,
  pointTimeWithinEngineLimit,
} from './voice-duration-limit'

const FUZZ_VALUE = 1.5003827962299739e31 // F-0121: что набрал фазз в поле «Время»

describe('PTB-D1: формула предела', () => {
  test('предел — ёмкость Cardinal при 44100 Гц, поле — его тысячная снизу', () => {
    expect(GNAURAL_MAX_VOICE_SAMPLES).toBe(4294967295)
    expect(GNAURAL_SAMPLE_RATE).toBe(44100)
    expect(GNAURAL_MAX_VOICE_DURATION_SEC).toBe(4294967295 / 44100)
    expect(GNAURAL_MAX_POINT_TIME_SEC).toBe(97391.548)
    expect(GNAURAL_MAX_POINT_TIME_SEC).toBeLessThanOrEqual(GNAURAL_MAX_VOICE_DURATION_SEC)
    expect(GNAURAL_MAX_POINT_TIME_SEC + 0.001).toBeGreaterThan(GNAURAL_MAX_VOICE_DURATION_SEC)
  })

  test('проверка времени точки', () => {
    for (const ok of [0, 55010.418, 97391.548, 97391.5484, -5]) expect(pointTimeWithinEngineLimit(ok)).toBe(true)
    // 97391.5486 ≤ предела, но в файл ушёл бы квантованным 97391.549 — за пределом.
    for (const bad of [97391.549, 97391.5486, 1e12, FUZZ_VALUE, Number.POSITIVE_INFINITY, Number.NaN, '12', null]) {
      expect(pointTimeWithinEngineLimit(bad)).toBe(false)
    }
    // Отказ виден только на числе: незаконченный набор («», «1e» — v-model.number оставляет строку) — не отказ.
    expect(pointTimeOverEngineLimit(FUZZ_VALUE)).toBe(true)
    expect(pointTimeOverEngineLimit('1e')).toBe(false)
    expect(pointTimeOverEngineLimit('')).toBe(false)
    expect(pointTimeOverEngineLimit(1500)).toBe(false)
  })
})

describe('PTB-D1: согласие с движком', () => {
  const pas = readFileSync(resolve(import.meta.dir, '../../cli/core/GnauralSchedule.pas'), 'utf8')

  test('GnauralSchedule.pas: та же формула из тех же чисел', () => {
    const rate = /^\s*GNAURAL_SAMPLE_RATE\s*=\s*([0-9.]+)\s*;/m.exec(pas)
    expect(rate).not.toBeNull()
    expect(Number(rate![1])).toBe(GNAURAL_SAMPLE_RATE)
    // High(Cardinal) = 2^32 − 1 — по определению типа FPC (беззнаковое 32-битное).
    expect(pas).toMatch(/^\s*GNAURAL_MAX_VOICE_SAMPLES\s*=\s*High\(Cardinal\)\s*;/m)
    expect(pas).toMatch(
      /^\s*GNAURAL_MAX_VOICE_DURATION_SEC\s*=\s*Double\(GNAURAL_MAX_VOICE_SAMPLES\)\s*\/\s*Double\(GNAURAL_SAMPLE_RATE\)\s*;/m,
    )
    // Счётчики, ради которых предел существует, — всё ещё Cardinal: расширят — предел пересматривается.
    expect(pas).toMatch(/absoluteEnd\s*:\s*Cardinal;/)
  })

  const { gnauralExePath, gnauralCwd } = resolveGnauralExecutablePath()
  const HAS_EXE = gnauralExeLocksEnabled('voice-duration-limit.test.ts')

  describe.if(HAS_EXE)('живой Gnaural.exe', () => {
    let dir = ''
    let seq = 0
    beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gnaural-ptb-ui-')) })
    afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

    const strict = (aDuration: string): { ok: boolean; issues: { code: string; max?: number }[] } => {
      const filePath = join(dir, `case-${seq += 1}.gnaural`)
      writeFileSync(filePath, `<?xml version="1.0" encoding="UTF-8"?>
<gnaural><title>t</title><loops>1</loops><voice><description>v</description><id>0</id><type>0</type><entries>
<entry duration="${aDuration}" basefreq="220" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
<entry duration="0" basefreq="220" beatfreq="10" volume_left="0.5" volume_right="0.5"/>
</entries></voice></gnaural>
`)
      const proc = Bun.spawnSync([gnauralExePath, '--validate-strict', filePath], { cwd: gnauralCwd })
      expect(proc.exitCode).toBe(0)
      return JSON.parse(proc.stdout.toString()) as { ok: boolean; issues: { code: string; max?: number }[] }
    }

    test('предел движка — наше число; наибольшее время поля движок принимает, следующую тысячную — нет', () => {
      const over = strict('1e12')
      const issue = over.issues.find((i) => i.code === 'voice-too-long')
      expect(issue).toBeDefined()
      expect(issue!.max).toBeCloseTo(GNAURAL_MAX_VOICE_DURATION_SEC, 9)

      expect(strict(GNAURAL_MAX_POINT_TIME_SEC.toFixed(3)).ok).toBe(true)
      expect(strict((GNAURAL_MAX_POINT_TIME_SEC + 0.001).toFixed(3)).ok).toBe(false)
    }, 60_000)
  })
})

// ---- слой дорожек ---------------------------------------------------------------------------------

const entry = (startSec: number, endSec: number, base = 200): GnauralScheduleEntry => ({
  startSec, endSec, durationSec: endSec - startSec,
  baseFreqStart: base, baseFreqEnd: base,
  beatFreqHalfStart: 5, beatFreqHalfEnd: 5,
  volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1,
})

/** Один голос, точки 0, 10, 20, 30, 40, 60 (последняя — замыкающая цикличного формата). */
const schedule = (): GnauralScheduleData => {
  const entries = [entry(0, 10), entry(10, 20), entry(20, 30), entry(30, 40), entry(40, 60)]
  return {
    title: 'T', author: 'A', description: 'D', totalTimeSec: 60, loopCount: 1,
    overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
    voices: [{
      id: 7, type: 'binaural', typeIndex: 0, description: 'voice',
      hidden: false, muted: false, mono: false, color: null, audioFilePath: '',
      totalDurationSec: 60, entryCount: entries.length, entries,
    }],
  } as GnauralScheduleData
}
const V = 7
const LAST = 5
const BEFORE = [0, 10, 20, 30, 40, 60]

describe('PTB-D3: слой дорожек отказывает на времени за пределом', () => {
  const originalFetch = globalThis.fetch
  const originalInfo = console.info
  const originalWarn = console.warn
  beforeAll(() => {
    console.info = () => { /* синглтоны говорливы */ }
    console.warn = () => { /* без сервера транспорты деградируют — не предмет замка */ }
    globalThis.fetch = (async () => new Response('{}', { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
  })
  afterAll(() => {
    globalThis.fetch = originalFetch
    console.info = originalInfo
    console.warn = originalWarn
  })

  const harness = async () => {
    setActivePinia(createPinia())
    const scheduleRef = ref<GnauralScheduleData | null>(null)
    const pathRef = ref<string | null>(null)
    const scope = effectScope(true)
    const g = scope.run(() => useGtrackLanes(scheduleRef, pathRef))!
    scheduleRef.value = schedule()
    await nextTick()
    if (g.voices.value.length !== 1) throw new Error('модель не построилась')
    return { g, stop: () => scope.stop() }
  }
  const voiceTimes = (g: Awaited<ReturnType<typeof harness>>['g']): number[] => g.voices.value[0]!.points.map((p) => p.timeSec)
  const patch = { baseFreq: 200, beatFreqHalf: 5, volL: 1, volR: 1 }

  test('форма: 1.5e31 сразу — ни модели, ни живой правки, ни шага', async () => {
    const { g, stop } = await harness()
    expect(g.applyPointEdit({ voiceId: V, pointIndex: LAST }, { timeSec: FUZZ_VALUE, ...patch }, true)).toBe(false)
    expect(voiceTimes(g)).toEqual(BEFORE)
    expect(g.settleLiveEdit()).toBe(false) // живая правка не открылась
    expect(g.applyPointEdit({ voiceId: V, pointIndex: LAST }, { timeSec: FUZZ_VALUE, ...patch })).toBe(false)
    expect(voiceTimes(g)).toEqual(BEFORE)
    expect(g.undoSteps.value).toHaveLength(0)
    stop()
  })

  test('форма: «1.5e3» → «1.5e31» по мере набора — отказ возвращает модель к состоянию до ввода', async () => {
    const { g, stop } = await harness()
    expect(g.applyPointEdit({ voiceId: V, pointIndex: LAST }, { timeSec: 1500, ...patch }, true)).toBe(true)
    expect(voiceTimes(g)[LAST]).toBe(1500) // законное промежуточное — как сегодня
    expect(g.applyPointEdit({ voiceId: V, pointIndex: LAST }, { timeSec: FUZZ_VALUE, ...patch }, true)).toBe(false)
    expect(voiceTimes(g)).toEqual(BEFORE)
    // Уход фокуса с отказанным значением: коммит отказан, правка закрывается без шага.
    expect(g.applyPointEdit({ voiceId: V, pointIndex: LAST }, { timeSec: FUZZ_VALUE, ...patch })).toBe(false)
    g.settleLiveEdit()
    expect(voiceTimes(g)).toEqual(BEFORE)
    expect(g.undoSteps.value).toHaveLength(0)
    stop()
  })

  test('форма: время на пределе применяется — один шаг', async () => {
    const { g, stop } = await harness()
    expect(g.applyPointEdit({ voiceId: V, pointIndex: LAST }, { timeSec: GNAURAL_MAX_POINT_TIME_SEC, ...patch })).toBe(true)
    expect(voiceTimes(g)[LAST]).toBe(GNAURAL_MAX_POINT_TIME_SEC)
    expect(g.undoSteps.value).toHaveLength(1)
    stop()
  })

  test('ячейка времени таблицы: за пределом — отказ, живой и на коммите; на пределе — применяется', async () => {
    const { g, stop } = await harness()
    expect(g.setPointTime({ voiceId: V, pointIndex: LAST }, FUZZ_VALUE, true)).toBe(false)
    expect(g.settleLiveEdit()).toBe(false)
    expect(g.setPointTime({ voiceId: V, pointIndex: LAST }, 2000, true)).toBe(true)
    expect(g.setPointTime({ voiceId: V, pointIndex: LAST }, 1e12, true)).toBe(false)
    expect(voiceTimes(g)).toEqual(BEFORE)
    expect(g.setPointTime({ voiceId: V, pointIndex: LAST }, 1e12)).toBe(false)
    g.settleLiveEdit()
    expect(voiceTimes(g)).toEqual(BEFORE)
    expect(g.undoSteps.value).toHaveLength(0)
    expect(g.setPointTime({ voiceId: V, pointIndex: LAST }, GNAURAL_MAX_POINT_TIME_SEC)).toBe(true)
    expect(voiceTimes(g)[LAST]).toBe(GNAURAL_MAX_POINT_TIME_SEC)
    expect(g.undoSteps.value).toHaveLength(1)
    stop()
  })

  test('«Применить» таблицы: одна строка за пределом — отказ всей пачки, соседние значения тоже не применены', async () => {
    const { g, stop } = await harness()
    const rows = [
      { ref: { voiceId: V, pointIndex: 1 }, patch: { ...patch, baseFreq: 300 }, timeSec: 10 },
      { ref: { voiceId: V, pointIndex: LAST }, patch: { ...patch, baseFreq: 300 }, timeSec: FUZZ_VALUE },
    ]
    expect(g.setMultiplePointValues(rows)).toBe(false)
    expect(voiceTimes(g)).toEqual(BEFORE)
    expect(g.voices.value[0]!.points.map((p) => p.baseFreq)).toEqual(BEFORE.map(() => 200))
    expect(g.undoSteps.value).toHaveLength(0)
    expect(g.setMultiplePointValues(rows, true)).toBe(false)
    expect(g.settleLiveEdit()).toBe(false)
    stop()
  })
})
