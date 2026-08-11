// PS7.3 (владелец, 2026-08-11): «Программу перезапустил. Ничего не изменилось. #15 → добавить →
// Ctrl+Z → #16».
//
// PS7.1 и PS7.2 чинили undoEdit и формат журнала, и оба замка (T-24, T-25) зелены — но владелец
// ничего не увидел, потому что его Ctrl+Z туда не приходит НАПРЯМУЮ. Хоткей панели зовёт
// undoWithFocus, а тот оборачивает отмену правилом GT10.36 («перевести фокус на изменившуюся
// точку»), которое переставляет выделение ПОСЛЕ отмены. При откате вставки ничего не «появляется»,
// и правило падало в запасную ветку — прижать индекс цели, — подводя ровно соседнюю точку.
//
// Отсюда и урок замка: проверка композабла в одиночку ничего не говорит о жесте пользователя, если
// поверх него живёт вторая надстройка. Этот тест идёт ЖИВЫМ путём Ctrl+Z — через инспектор.
//
// Число «#15» в отчёте владельца — pointNumber инспектора (pointIndex + 1), то есть форма точки у
// него открыта; именно поэтому обёртка и была в игре.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

import { useAudioStore } from '../stores/audio'
import { useSharedGtrackLanes } from './use-gtrack-lanes'
import { usePointInspector } from './use-point-inspector'

const FILE = 'C:/probe/ps7-inspector-undo.gnaural'

const scheduleFixture = (): unknown => ({
  title: 'probe',
  author: 'probe',
  description: 'ps7 inspector undo focus',
  totalTimeSec: 40,
  loopCount: 1,
  overallVolL: 1,
  overallVolR: 1,
  stereoSwap: false,
  voiceCount: 1,
  voices: [
    {
      id: 0,
      type: 'binaural',
      typeIndex: 0,
      description: 'voice',
      hidden: false,
      muted: false,
      mono: false,
      color: null,
      audioFilePath: '',
      totalDurationSec: 40,
      entryCount: 5,
      entries: [0, 1, 2, 3].map((aIndex) => ({
        startSec: aIndex * 10,
        endSec: (aIndex + 1) * 10,
        durationSec: 10,
        baseFreqStart: 200 + aIndex * 10,
        baseFreqEnd: 200 + (aIndex + 1) * 10,
        beatFreqHalfStart: 5,
        beatFreqHalfEnd: 5,
        volLStart: 1,
        volLEnd: 1,
        volRStart: 1,
        volREnd: 1,
      })),
    },
  ],
})

const DOC_XML = `<?xml version="1.0"?>
<gnaural>
    <voicecount>1</voicecount>
    <totaltime>40</totaltime>
    <loops>1</loops>
    <voice>
        <id>0</id>
        <type>0</type>
        <description>voice</description>
        <voice_state>1</voice_state>
        <voice_mute>0</voice_mute>
        <voice_mono>0</voice_mono>
        <voice_hide>0</voice_hide>
        <entrycount>5</entrycount>
        <entries>
            <entry duration="10" basefreq="200" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="10" basefreq="210" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="10" basefreq="220" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="10" basefreq="230" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="0" basefreq="240" beatfreq="10" volume_left="1" volume_right="1"/>
        </entries>
    </voice>
</gnaural>
`

const originalFetch = globalThis.fetch
const originalInfo = console.info

beforeAll(() => {
  console.info = () => { /* синглтоны рассказывают о себе; проверки читают состояние, не текст */ }
  globalThis.fetch = (async (aInput: unknown) => {
    const url = typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/editor?')) {
      return new Response(JSON.stringify({ filePath: FILE, content: DOC_XML, modifiedAtMs: 1000 }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/audio/schedule')) {
      return new Response(JSON.stringify(scheduleFixture()), { headers: { 'content-type': 'application/json' } })
    }
    throw new Error('ps7-inspector-undo-focus.test: network disabled')
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
  console.info = originalInfo
})

const boot = async (): Promise<ReturnType<typeof useSharedGtrackLanes>> => {
  setActivePinia(createPinia())
  const audio = useAudioStore() as unknown as Record<string, unknown>
  audio.selectedPath = FILE
  audio.selectedNode = { path: FILE, fileKind: 'gnaural', name: 'ps7.gnaural' }
  await (audio.loadGnauralSchedule as (aPath: string) => Promise<void>)(FILE)
  const gtracks = useSharedGtrackLanes()
  await nextTick()
  return gtracks
}

// Синглтоны на файл теста: история и цель инспектора копятся, поэтому фазы идут одним сценарием —
// так же, как их делает владелец руками. Более того, слой дорожек — синглтон ПРОЦЕССА: в полном
// прогоне модель приходит от соседнего файла, поэтому ни голос, ни раскладка точек здесь не прибиты
// числами (на этом уже падал T-24). Проверяется требование, а не геометрия.
describe('PS7.3: Ctrl+Z при открытой форме точки возвращает ту же активную точку', () => {
  test('жест владельца целиком: активна точка, добавить, отменить — активна снова она', async () => {
    const gtracks = await boot()
    const inspector = usePointInspector()
    const voiceId = gtracks.model.value!.schedule.voices[0]!.id
    const laneId = gtracks.lanes.value.find((l) => l.voiceIds.includes(voiceId))?.id
      ?? gtracks.lanes.value[0]?.id ?? gtracks.addLane()
    const voice = (): { points: readonly { id: string; timeSec: number }[] } | undefined => gtracks.getVoice(voiceId)
    const pointsBefore = voice()?.points.length ?? 0
    expect(pointsBefore).toBeGreaterThan(2) // нужна средняя точка с соседом справа

    // Форма точки открыта на средней точке — как у владельца (#15 = pointIndex 14).
    inspector.setTarget(laneId, { voiceId, pointIndex: 1 })
    await nextTick()
    const activeId = voice()!.points[1]!.id
    expect(gtracks.selection.value?.pointIndex).toBe(1)
    expect(inspector.pointDialogTarget.value?.pointIndex).toBe(1)

    // --- фаза 1: добавление с графика (двойной клик по кривой) ---------------------------------
    const between = (voice()!.points[1]!.timeSec + voice()!.points[2]!.timeSec) / 2
    expect(gtracks.insertPointAt(laneId, voiceId, between)).toBe(true)
    await nextTick()
    expect(voice()!.points.length).toBe(pointsBefore + 1)

    inspector.undoWithFocus() // ровно то, что делает Ctrl+Z в панели
    await nextTick()

    expect(voice()!.points.length).toBe(pointsBefore)
    // Та же точка, а не соседняя: сверяем по личности — подмена соседом и есть дефект.
    expect(voice()!.points[gtracks.selection.value!.pointIndex]!.id).toBe(activeId)
    expect(inspector.pointDialogTarget.value?.pointId).toBe(activeId) // форма показывает её же

    // --- фаза 2: добавление кнопкой самой формы («добавить точку справа») -----------------------
    inspector.addPointToRight()
    await nextTick()
    expect(voice()!.points.length).toBe(pointsBefore + 1)

    inspector.undoWithFocus()
    await nextTick()

    expect(voice()!.points.length).toBe(pointsBefore)
    expect(voice()!.points[gtracks.selection.value!.pointIndex]!.id).toBe(activeId)
    expect(inspector.pointDialogTarget.value?.pointId).toBe(activeId)

    // --- фаза 3: правило GT10.36 не сломано — отмена УДАЛЕНИЯ возвращает фокус на точку ---------
    // Здесь оба требования согласны, и замок обязан это удерживать: журнал возвращает выделение на
    // удалённую точку — ровно то, чего добивался GT10.36.
    inspector.deleteCurrentPointFromDialog()
    await nextTick()
    expect(voice()!.points.length).toBe(pointsBefore - 1)

    inspector.undoWithFocus()
    await nextTick()

    expect(voice()!.points.length).toBe(pointsBefore)
    expect(voice()!.points[gtracks.selection.value!.pointIndex]!.id).toBe(activeId)
  })
})
