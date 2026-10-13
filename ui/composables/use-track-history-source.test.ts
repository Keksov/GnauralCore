// ЗАМОК NP-D22 (владелец 2026-09-16) — «ПРИМЕНИТЬ» НА СТРОКЕ, ГДЕ ГОЛОС БЫЛ ПУСТ, ОПУСТОШАЕТ ГОЛОС.
//
// Что стерегётся. `rollbackToCursor` — это «Применить» строки панели журнала трека: состояние голоса
// восстанавливается из дельт и записывается ОДНОЙ новой живой правкой (JF-D12). До NP-D22 у него
// стоял порог `s.points.length >= 2`: строка, на которой пользователь оставил голос пустым (или с
// одной точкой), применялась «наполовину» — имя и mono переезжали, а точки МОЛЧА оставались
// текущими, и кнопка при этом отвечала «сделано». NP-D7 снял такой же порог с самого
// `replaceVoicePoints`, здесь остался его последний след.
//
// Почему замок именно на этом уровне. Проверять композабл-обёртку бессмысленно, если звать не ту
// функцию: замок гоняет НАСТОЯЩИЙ `rollbackToCursor` настоящего источника, поверх настоящей модели
// дорожек и настоящего журнала. Подменён ровно один шов — fetch: персистентность (проект, журнал на
// сервере, запись файла) деградирует до «нет сети», а предмет замка — чистая реконструкция.
//
// ОСНАСТКА — СВОЙ экземпляр дорожек, а не общий синглтон (образец: reset-initial-clear-history).
// Синглтон дорожек один на весь прогон bun и в полном наборе приезжает с моделью и историей
// СОСЕДНЕГО файла — замок на нём был бы зелен соло и красен в наборе. Ради этого у
// `buildTrackHistorySource` есть параметры с обычными умолчаниями; продакшен-путь
// (`useTrackHistorySource`) их не передаёт и не меняется.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import type { GnauralScheduleData } from '../protocol'
import { useGtrackLanes } from './use-gtrack-lanes'
import { buildTrackHistorySource } from './use-track-history-source'

/** Один голос, три точки — минимум, на котором есть что терять при «Применить». */
const scheduleFixture = (): GnauralScheduleData => ({
  title: 'np-d22', author: 'probe', description: 'track history apply', totalTimeSec: 20, loopCount: 1,
  overallVolL: 1, overallVolR: 1, stereoSwap: false, voiceCount: 1,
  voices: [{
    id: 0, type: 'binaural', typeIndex: 0, description: 'alpha', hidden: false, muted: false,
    mono: false, color: null, audioFilePath: '', totalDurationSec: 20, entryCount: 2,
    entries: [
      { startSec: 0, endSec: 10, durationSec: 10, baseFreqStart: 173, baseFreqEnd: 173, beatFreqHalfStart: 5, beatFreqHalfEnd: 5, volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1 },
      { startSec: 10, endSec: 20, durationSec: 10, baseFreqStart: 173, baseFreqEnd: 173, beatFreqHalfStart: 5, beatFreqHalfEnd: 5, volLStart: 1, volLEnd: 1, volRStart: 1, volREnd: 1 },
    ],
  }],
})

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn

beforeAll(() => {
  console.info = () => { /* синглтоны говорливы; замок читает состояние, а не текст */ }
  console.warn = () => { /* деградация транспортов до «без персистентности» — не предмет замка */ }
  globalThis.fetch = (async () =>
    new Response('{}', { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
})

const until = async (cond: () => boolean, what: string, ms = 5000): Promise<void> => {
  const deadline = Date.now() + ms
  for (;;) {
    if (cond()) return
    if (Date.now() >= deadline) throw new Error(`не дождались за ${ms} мс: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function makeHarness() {
  setActivePinia(createPinia())
  const scheduleRef = ref<GnauralScheduleData | null>(null)
  // Путь НЕ задаётся: предмет замка — реконструкция, а файл втянул бы за собой проект и запись.
  const pathRef = ref<string | null>(null)
  const scope = effectScope(true)
  const gtracks = scope.run(() => useGtrackLanes(scheduleRef, pathRef))!
  scheduleRef.value = scheduleFixture()
  await nextTick()
  await until(() => gtracks.model.value !== null, 'модель собрана')
  await until(() => gtracks.lanes.value.length > 0, 'дорожка по умолчанию построена')
  const laneId = ref<number | null>(gtracks.lanes.value[0]!.id)
  const source = scope.run(() => buildTrackHistorySource(gtracks, laneId))!
  const voiceId = gtracks.lanes.value[0]!.voiceIds[0]!
  const points = (): number => gtracks.getVoice(voiceId)!.points.length
  return { gtracks, source, voiceId, points }
}

describe('NP-D22: «Применить» восстанавливает состояние ЛЮБОЙ длины', () => {
  test('строка, на которой голос был пуст, опустошает голос', async () => {
    const h = await makeHarness()
    const stepsAtStart = h.gtracks.undoSteps.value.length
    expect(h.points()).toBe(3)

    // Шаг 1: голос опустошён (NP-D7 разрешает 0 точек). Шаг 2: одна точка возвращена.
    expect(h.gtracks.applyEditTransaction((m) => m.replaceVoicePoints(h.voiceId, []), 'checkout')).toBe(true)
    expect(h.gtracks.applyEditTransaction(
      (m) => { m.appendPoint(h.voiceId, 0, { baseFreq: 173, beatFreqHalf: 5, volL: 1, volR: 1 }) },
      'point-insert',
    )).toBe(true)
    await nextTick()
    expect(h.gtracks.undoSteps.value.length).toBe(stepsAtStart + 2)

    // ДО ДЕЙСТВИЯ ожидаемое состояние обязано быть ЛОЖНЫМ: голос НЕ пуст, иначе зелень ниже
    // получилась бы сама собой.
    expect(h.points()).toBe(1)

    const rows = h.source.undoSteps.value.length
    // Строка `rows - 1` — состояние ПОСЛЕ первого шага, то есть пустой голос.
    expect(h.source.rollbackToCursor(rows - 1)).toBe(true)
    await nextTick()

    // Раньше здесь оставалась ОДНА точка: порог `>= 2` молча сохранял текущие точки,
    // а кнопка при этом отвечала «сделано».
    expect(h.points()).toBe(0)
    // И это одна НОВАЯ живая запись (компенсирующий откат), а не переписанная история.
    expect(h.gtracks.undoSteps.value.length).toBe(stepsAtStart + 3)
    expect(h.gtracks.undoSteps.value[h.gtracks.undoSteps.value.length - 1]!.kind).toBe('checkout')
  })

  test('обратно: строка с одной точкой возвращает ровно одну точку', async () => {
    const h = await makeHarness()
    expect(h.gtracks.applyEditTransaction(
      (m) => m.replaceVoicePoints(h.voiceId, [{ ...h.gtracks.getVoice(h.voiceId)!.points[0]! }]),
      'checkout',
    )).toBe(true)
    expect(h.gtracks.applyEditTransaction((m) => m.replaceVoicePoints(h.voiceId, []), 'checkout')).toBe(true)
    await nextTick()
    expect(h.points()).toBe(0)

    const rows = h.source.undoSteps.value.length
    expect(h.source.rollbackToCursor(rows - 1)).toBe(true)
    await nextTick()
    expect(h.points()).toBe(1)
  })
})
