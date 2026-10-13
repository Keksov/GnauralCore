// ЗАМОК NP4.1 (new-project, NP-D12) — СВЯЗКА `currentVoiceId` С ЖИВЫМИ ДОРОЖКАМИ.
//
// Само правило — чистое, и оно заперто в current-voice.test.ts. Этот замок про ПОДВОД ФАКТОВ:
// что композабл кормит правило голосами СФОКУСИРОВАННОЙ дорожки (а не всей стопки), берёт
// РАЗРЕШЁННЫЕ голоса, и что «выбор» — это `selection.voiceId`. Промахнуться здесь можно так, что
// чистые юниты останутся зелёными: подставить `lane.voiceIds` вместо `lane.voices`, взять
// `focusedLaneId` без сверки с видимой стопкой, перепутать выбор с якорем множественного выбора.
// Все три варианта дают живое меню с НЕ ТЕМ адресатом у «Удалить голос» (NP5.3).
//
// ОСНАСТКА — СВОЙ экземпляр композабла в своём effectScope (образец np14-voice-lanes): синглтон
// дорожек один на весь прогон bun и в полном наборе приходит с моделью соседнего файла. Подменён
// ровно один шов — fetch.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref } from 'vue'

import type { GnauralScheduleData } from '../protocol'
import { useGtrackLanes } from './use-gtrack-lanes'

const FILE = 'C:/probe/np41-current-voice.gnaural'
const PROJECT_ID = 'np41-project'

/** Три ТОНАЛЬНЫХ голоса: раскладка по умолчанию даёт каждому свою дорожку (GT-D13), и «дорожка с
 *  несколькими голосами» собирается из них же — toggleLaneVoice. */
const scheduleFixture = (): unknown => ({
  title: 'np41',
  author: 'np41',
  description: 'current voice',
  totalTimeSec: 30,
  loopCount: 1,
  overallVolL: 1,
  overallVolR: 1,
  stereoSwap: false,
  voiceCount: 3,
  voices: [0, 1, 2].map((aVoiceId) => ({
    id: aVoiceId,
    type: 'binaural',
    typeIndex: 0,
    description: `voice ${aVoiceId}`,
    hidden: false,
    muted: false,
    mono: false,
    color: null,
    audioFilePath: '',
    totalDurationSec: 30,
    entryCount: 3,
    entries: [0, 1].map((aIndex) => ({
      startSec: aIndex * 15,
      endSec: (aIndex + 1) * 15,
      durationSec: 15,
      baseFreqStart: 200 + aVoiceId * 10 + aIndex,
      baseFreqEnd: 200 + aVoiceId * 10 + aIndex + 1,
      beatFreqHalfStart: 5,
      beatFreqHalfEnd: 5,
      volLStart: 1,
      volLEnd: 1,
      volRStart: 1,
      volREnd: 1,
    })),
  })),
})

const DOC_XML = `<?xml version="1.0"?>
<gnaural>
    <voicecount>3</voicecount>
    <totaltime>30</totaltime>
    <loops>1</loops>
${[0, 1, 2].map((aVoiceId) => `    <voice>
        <id>${aVoiceId}</id>
        <type>0</type>
        <description>voice ${aVoiceId}</description>
        <voice_state>1</voice_state>
        <voice_mute>0</voice_mute>
        <voice_mono>0</voice_mono>
        <voice_hide>0</voice_hide>
        <entrycount>3</entrycount>
        <entries>
            <entry duration="15" basefreq="${200 + aVoiceId * 10}" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="15" basefreq="${201 + aVoiceId * 10}" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="0" basefreq="${202 + aVoiceId * 10}" beatfreq="10" volume_left="1" volume_right="1"/>
        </entries>
    </voice>`).join('\n')}
</gnaural>
`

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn
let mtime = 1000

const json = (aBody: unknown): Response =>
  new Response(JSON.stringify(aBody), { headers: { 'content-type': 'application/json' } })

beforeAll(() => {
  console.info = () => { /* синглтоны говорливы; проверки читают состояние, а не текст */ }
  console.warn = () => { /* деградация транспортов до «без персистентности» — не предмет замка */ }
  globalThis.fetch = (async (aInput: unknown, aInit?: { method?: string, body?: string }) => {
    const url = typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/editor/save')) {
      mtime += 1
      return json({ filePath: FILE, changed: true, modifiedAtMs: mtime })
    }
    if (url.includes('/api/audio/editor?')) return json({ filePath: FILE, content: DOC_XML, modifiedAtMs: mtime })
    if (url.includes('/api/audio/schedule')) return json(scheduleFixture())
    if (url.includes('/api/projects/open')) {
      return json({
        id: PROJECT_ID,
        dir: 'C:/probe/projects/np41',
        source: { path: FILE, name: 'np41-current-voice.gnaural', bytes: 900, mtimeMs: mtime, hash: 'np41hash' },
        sourceStatus: 'ok',
        createdAt: '2026-09-16',
        updatedAt: '2026-09-16',
        sections: [],
        undoJournalBytes: null,
        projectBytes: 0,
      })
    }
    if (url.includes('/api/projects/shadow')) {
      return json({ id: PROJECT_ID, matchesSource: false, currentHash: 'np41hash', currentBytes: 900, shadow: null })
    }
    if (url.includes('/api/projects/undo-log/append')) {
      // QA-I66 (F-0064): подтверждаем ровно столько, сколько приняли — иначе пачка вечно
      // пересылается по таймеру и отравляет стабы СЛЕДУЮЩИХ файлов набора.
      const batch = JSON.parse(String(aInit?.body ?? '{}')) as { id?: string, commits?: unknown[] }
      return json({
        id: String(batch.id ?? PROJECT_ID),
        appended: (batch.commits ?? []).length,
        skipped: 0,
        rejectedFrom: null,
        refs: { main: null, head: null, tags: {} },
      })
    }
    if (url.includes('/api/projects/undo-log')) {
      return json({ id: PROJECT_ID, commits: [], refs: { main: null, head: null, tags: {} }, hasMore: false })
    }
    if (url.includes('/api/projects/section')) return json({ id: PROJECT_ID, section: null })
    return json({})
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
})

const until = async (aCond: () => boolean, aWhat: string, aMs = 6000): Promise<void> => {
  const deadline = Date.now() + aMs
  for (;;) {
    if (aCond()) return
    if (Date.now() >= deadline) throw new Error(`не дождались за ${aMs} мс: ${aWhat}`)
    await new Promise((aResolve) => setTimeout(aResolve, 20))
  }
}

const makeHarness = async () => {
  setActivePinia(createPinia())
  const scheduleRef = ref<GnauralScheduleData | null>(null)
  const pathRef = ref<string | null>(null)
  const scope = effectScope(true)
  const gtracks = scope.run(() => useGtrackLanes(scheduleRef, pathRef))!
  pathRef.value = FILE
  scheduleRef.value = scheduleFixture() as GnauralScheduleData
  await nextTick()
  await until(() => gtracks.model.value !== null, 'модель собрана')
  /** Дорожка голоса — так же, как её ищет AudioPage под «Свойства голоса». */
  const laneOf = (aVoiceId: number): number => {
    const lane = gtracks.lanes.value.find((l) => l.voiceIds.includes(aVoiceId))
    if (lane === undefined) throw new Error(`голос ${aVoiceId} не лежит ни в одной дорожке`)
    return lane.id
  }
  return { gtracks, laneOf }
}

test('NP-D12: currentVoiceId идёт за фокусом дорожки и за выбранной точкой', async () => {
  const { gtracks, laneOf } = await makeHarness()
  expect(gtracks.voices.value.map((v) => v.id)).toEqual([0, 1, 2])

  // Свежее состояние: фокуса нет, точка не выбрана — разделы Голос/Точка серые.
  expect(gtracks.focusedLaneId.value).toBeNull()
  expect(gtracks.selection.value).toBeNull()
  expect(gtracks.currentVoiceId.value).toBeNull()

  // Без фокуса ответ даёт выбранная точка.
  gtracks.selectPoint(laneOf(0), { voiceId: 0, pointIndex: 0 })
  await nextTick()
  expect(gtracks.currentVoiceId.value).toBe(0)

  // Фокус на дорожке с ОДНИМ голосом сильнее выбора в другой дорожке.
  gtracks.setFocusedLane(laneOf(2))
  await nextTick()
  expect(gtracks.currentVoiceId.value).toBe(2)

  // Дорожка с НЕСКОЛЬКИМИ голосами, выбор снаружи — первый голос дорожки.
  const shared = laneOf(2)
  gtracks.toggleLaneVoice(shared, 1)
  await nextTick()
  expect(gtracks.lanes.value.find((l) => l.id === shared)?.voiceIds).toEqual([2, 1])
  expect(gtracks.selection.value?.voiceId).toBe(0)
  expect(gtracks.currentVoiceId.value).toBe(2)

  // Тот же случай, но выбор ВНУТРИ этой дорожки — голос выбора, а не первый.
  gtracks.selectPoint(shared, { voiceId: 1, pointIndex: 0 })
  await nextTick()
  expect(gtracks.currentVoiceId.value).toBe(1)

  // Пустая дорожка (addLane, GT10.14) не гасит выбранную точку.
  const emptyLane = gtracks.addLane()
  gtracks.setFocusedLane(emptyLane)
  await nextTick()
  expect(gtracks.focusedLane.value?.voices ?? []).toEqual([])
  expect(gtracks.currentVoiceId.value).toBe(1)

  // Ни фокуса, ни выбора — null.
  gtracks.setFocusedLane(null)
  gtracks.clearSelection()
  await nextTick()
  expect(gtracks.currentVoiceId.value).toBeNull()
})
