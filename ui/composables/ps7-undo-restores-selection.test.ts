// PS7.1 (владелец, 2026-08-10, приёмка П7 НЕ прошла): «После отката добавления точки, активной
// должна стать точка, которая была активной до добавления. Сейчас после отмены добавления точки
// активной становится следующая за ней, хотя перед этим активной была предыдущая: активная #2 —
// добавил точку — откатил добавление — активной стала #3. Это должен быть универсальный механизм».
//
// Механизм дефекта виден в коде без гадания: insertPointAt делает активной новую точку ПО ПОЗИЦИИ, а
// undoEdit выделение не трогал вовсе — после удаления вставленной точки тот же индекс указывает уже
// на следующую.
//
// Харнесс тот же, что в auto-file-write.test.ts: настоящие синглтоны (стор + общая модель дорожек),
// fetch подменён. Замок написан ДО починки и обязан падать (дисциплина PEC-D4).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

import { useAudioStore } from '../stores/audio'
import { useSharedGtrackLanes } from './use-gtrack-lanes'

const FILE = 'C:/probe/ps7-undo-selection.gnaural'

/** Один голос с четырьмя точками: «предыдущая», «вставленная» и «следующая» различимы. */
const scheduleFixture = (): unknown => ({
  title: 'probe',
  author: 'probe',
  description: 'ps7 selection-after-undo',
  totalTimeSec: 30,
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
      totalDurationSec: 30,
      entryCount: 4,
      entries: [0, 1, 2].map((aIndex) => ({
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
    <totaltime>30</totaltime>
    <loops>1</loops>
    <voice>
        <id>0</id>
        <type>0</type>
        <description>voice</description>
        <voice_state>1</voice_state>
        <voice_mute>0</voice_mute>
        <voice_mono>0</voice_mono>
        <voice_hide>0</voice_hide>
        <entrycount>4</entrycount>
        <entries>
            <entry duration="10" basefreq="200" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="10" basefreq="210" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="10" basefreq="220" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="0" basefreq="230" beatfreq="10" volume_left="1" volume_right="1"/>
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
    // Как в соседнем харнессе: остальной транспорт (проект, журнал, сохранение) ОТКЛЮЧЁН броском —
    // иначе правдоподобная заглушка доедет до restoreFromProject и тот упадёт на чужой форме ответа.
    throw new Error('ps7-undo-restores-selection.test: network disabled')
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

// Модель дорожек — СИНГЛТОН на файл теста: история копится между проверками, поэтому три фазы идут
// одним сценарием, как их и делает владелец руками, а не тремя независимыми тестами.
describe('PS7.1: отмена возвращает выделение, которое было в момент жеста', () => {
  test('вставка, вставка без выделения и удаление — отмена каждый раз возвращает прежнюю активную', async () => {
    const gtracks = await boot()
    const laneId = gtracks.lanes.value[0]?.id ?? gtracks.addLane()
    const points = (): number => gtracks.model.value?.schedule.voices[0]?.points.length ?? 0
    const pointsBefore = points()
    expect(pointsBefore).toBeGreaterThan(2)

    // --- фаза 1: жест владельца дословно ------------------------------------------------------
    // Индексы НЕ прибиты числами: проверяется само требование, а не геометрия вставки — в полном
    // прогоне соседние файлы оставляют другую раскладку, и жёсткое «должно стать 2» падало на этом.
    gtracks.selectPoint(laneId, { voiceId: 0, pointIndex: 1 })
    const activeBefore = gtracks.selection.value?.pointIndex
    expect(activeBefore).toBe(1)

    expect(gtracks.insertPointAt(laneId, 0, 15)).toBe(true)
    expect(points()).toBe(pointsBefore + 1)
    // Что становится активным СРАЗУ после вставки — здесь не предмет проверки: это зависит от того,
    // куда легла новая точка, и в полном прогоне раскладка другая. Предмет — состояние ПОСЛЕ отмены.

    gtracks.undoEdit()

    expect(points()).toBe(pointsBefore)
    // Суть требования: вернулась ТА ЖЕ точка, что была активной до добавления, а не соседняя.
    expect(gtracks.selection.value?.pointIndex).toBe(activeBefore)
    expect(gtracks.selection.value?.voiceId).toBe(0)

    // --- фаза 2: «если она вообще была» -------------------------------------------------------
    gtracks.selectPoint(laneId, null)
    expect(gtracks.selection.value).toBeNull()

    expect(gtracks.insertPointAt(laneId, 0, 15)).toBe(true)
    gtracks.undoEdit()

    expect(points()).toBe(pointsBefore)
    expect(gtracks.selection.value).toBeNull() // нечего возвращать — и не возвращаем

    // --- фаза 3: универсальность (не только вставка) -------------------------------------------
    gtracks.selectPoint(laneId, { voiceId: 0, pointIndex: 1 })
    expect(gtracks.removeSelectedPoint()).toBe(true)
    expect(points()).toBe(pointsBefore - 1)
    expect(gtracks.selection.value).toBeNull()

    gtracks.undoEdit()

    expect(points()).toBe(pointsBefore)
    expect(gtracks.selection.value?.pointIndex).toBe(1)
  })
})
