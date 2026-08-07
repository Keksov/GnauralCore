// F-0007 (point-target-identity, PTI1.1): форма точки не имеет права молча показывать СОСЕДНЮЮ
// точку, когда открытая в ней точка исчезла.
//
// Механизм (живая сессия владельца, улики с диска + чтение кода): цель инспектора хранит только
// pointIndex; insertPointAt ставит селекцию на вставленную точку, и форма следует за ней; внешняя
// отмена (Ctrl+Z в главном окне) убирает вставленную точку, селекцию не трогая — и под тем же
// индексом оказывается СЛЕДУЮЩАЯ точка. closeIfPointGone ловит лишь выход за границы массива;
// смену личности под индексом не видит никто. Владелец сверял форму с журнальной записью «#35»
// (бит 5 -> 9), а форма показывала бит соседки — 3.87 против 3.88 у исчезнувшей, на глаз «то же
// старое значение».
//
// Замок написан ДО починки и обязан падать (дисциплина PEC-D4). Здоровое поведение (PTI-D1,
// QA-I16): личность (pointId, BM-D2) первична; точка исчезла — форма закрывается и протухшая
// селекция снимается, соседа показывать нельзя.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

import { useAudioStore } from '../stores/audio'
import { useSharedGtrackLanes } from './use-gtrack-lanes'
import { usePointInspector } from './use-point-inspector'
import { usePointInspectorSnapshot } from './use-point-inspector-snapshot'

const FILE = 'C:/probe/f0007-point-target-identity.gnaural'

/** Та же проводная форма, что в auto-file-write: два голоса по два сегмента (3 точки на голос). */
function scheduleFixture(): unknown {
  const segment = (id: number, index: number, startSec: number, endSec: number, over: Record<string, number> = {}): unknown => ({
    startSec,
    endSec,
    durationSec: endSec - startSec,
    baseFreqStart: 200 + id * 10,
    baseFreqEnd: 200 + id * 10,
    beatFreqHalfStart: 5 + index,
    beatFreqHalfEnd: 6 + index,
    volLStart: 1,
    volLEnd: 1,
    volRStart: 1,
    volREnd: 1,
    ...over,
  })
  const voice = (id: number, description: string, entries: unknown[]): unknown => ({
    id,
    type: 'binaural',
    typeIndex: id,
    description,
    hidden: false,
    muted: false,
    mono: false,
    color: null,
    audioFilePath: '',
    totalDurationSec: 60,
    entryCount: 2,
    entries,
  })
  return {
    title: 'probe',
    author: 'probe',
    description: 'point-target-identity repro',
    totalTimeSec: 60,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 2,
    voices: [
      // JF7.6: настоящий дамп ЗАВОРАЧИВАЕТСЯ — последний сегмент кончается значениями первой точки.
      voice(0, 'alpha', [
        segment(0, 0, 0, 30),
        segment(0, 1, 30, 60, { beatFreqHalfEnd: 5 }),
      ]),
      voice(1, 'beta', [segment(1, 0, 0, 30), segment(1, 1, 30, 60, { beatFreqHalfEnd: 5 })]),
    ],
  }
}

const DOC_XML = `<?xml version="1.0" encoding="UTF-8"?>
<gnaural>
    <title>probe</title>
    <loops>1</loops>
    <overallvolume_left>1.0</overallvolume_left>
    <overallvolume_right>1.0</overallvolume_right>
    <stereoswap>0</stereoswap>
    <voice>
        <id>0</id>
        <description>alpha</description>
        <entrycount>2</entrycount>
        <entries>
            <entry duration="30" basefreq="200" beatfreq="10" volume_left="1" volume_right="1"/>
            <entry duration="30" basefreq="200" beatfreq="12" volume_left="1" volume_right="1"/>
        </entries>
    </voice>
    <voice>
        <id>1</id>
        <description>beta</description>
        <entrycount>2</entrycount>
        <entries>
            <entry duration="30" basefreq="210" beatfreq="12" volume_left="1" volume_right="1"/>
            <entry duration="30" basefreq="210" beatfreq="14" volume_left="1" volume_right="1"/>
        </entries>
    </voice>
</gnaural>
`

let mtime = 1000
const originalFetch = globalThis.fetch
const originalInfo = console.info

beforeAll(() => {
  console.info = () => { /* синглтоны говорливы; проверки читают состояние, не текст (JF7.8) */ }
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/editor/save')) {
      // Чужие и свои сохранения просто подтверждаем: этот замок про цель формы, не про файл.
      const req = JSON.parse(init?.body ?? '{}') as { path?: string }
      mtime += 1
      return new Response(JSON.stringify({ filePath: req.path ?? FILE, changed: true, modifiedAtMs: mtime }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/audio/editor?')) {
      return new Response(JSON.stringify({ filePath: FILE, content: DOC_XML, modifiedAtMs: mtime }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/audio/schedule')) {
      return new Response(JSON.stringify(scheduleFixture()), { headers: { 'content-type': 'application/json' } })
    }
    // Транспорты undo-log/project-store деградируют до «без персистентности» — как в остальных харнессах.
    throw new Error('f0007-point-target-identity.test: network disabled')
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
  console.info = originalInfo
})

describe('F-0007: цель формы точки при откате вставки', () => {
  test('точка исчезла — форма закрывается, а не показывает соседа под тем же индексом', async () => {
    // ИЗМЕРЕНО (f0004, pair4): реестр модулей у bun ОБЩИЙ на прогон, синглтоны привязаны к пинии,
    // где были созданы первыми. Пинию создаём только в соло-прогоне.
    if (getActivePinia() === undefined) setActivePinia(createPinia())
    const audio = useAudioStore() as unknown as Record<string, unknown>
    audio.selectedPath = FILE
    audio.selectedNode = { path: FILE, fileKind: 'gnaural', name: 'probe.gnaural' }
    await (audio.loadGnauralSchedule as (path: string) => Promise<void>)(FILE)

    const gtracks = useSharedGtrackLanes()
    const inspector = usePointInspector()
    const snapshot = usePointInspectorSnapshot()
    await nextTick()
    const until = async (aCond: () => boolean, aMs = 6000): Promise<void> => {
      const deadline = Date.now() + aMs
      while (!aCond() && Date.now() < deadline) {
        await Bun.sleep(50)
        await nextTick()
      }
      await nextTick()
    }

    // --- дренаж соседей: хвостовые таймеры общего синглтона отрабатывают на нашем стабе --------
    await Bun.sleep(700)
    await nextTick()
    if (gtracks.fileConflict.value !== null) gtracks.resolveFileConflict('reload')
    await until(() => gtracks.fileConflict.value === null && !gtracks.dirty.value, 4000)
    inspector.closeInspector()
    gtracks.clearSelection()
    await nextTick()

    const laneId = gtracks.lanes.value[0]!.id
    const voice0 = (): readonly { id: string; beatFreqHalf: number }[] =>
      gtracks.getVoice(0)!.points.map((p) => ({ id: p.id, beatFreqHalf: p.beatFreqHalf }))
    const countBefore = voice0().length
    expect(countBefore).toBe(3) // два сегмента = три точки (замыкающая зеркалит первую, QA-I01)

    // --- вставка: селекция сама встаёт на вставленную точку, форма открывается на ней ----------
    expect(gtracks.insertPointAt(laneId, 0, 45)).toBe(true)
    await nextTick()
    expect(voice0().length).toBe(4)
    const inserted = gtracks.getPoint({ voiceId: 0, pointIndex: 2 })!
    const neighbourAfter = gtracks.getVoice(0)!.points[3]! // точка, которая скользнёт под индекс 2
    expect(inserted.id).not.toBe(neighbourAfter.id)
    inspector.setTarget(laneId, { voiceId: 0, pointIndex: 2 })
    await nextTick()
    expect(inspector.inspectorMode.value).toBe('single')
    const insertedBeat = snapshot.value.form!.beatFreq
    expect(insertedBeat).toBeCloseTo(inserted.beatFreqHalf * 2, 3)

    // --- внешняя отмена (Ctrl+Z главного окна): вставка исчезает, селекцию никто не трогает ----
    gtracks.undoEdit()
    await nextTick()
    await nextTick() // watch селекции/голосов — pre-flush; второй тик страхует каскад
    expect(voice0().length).toBe(3)
    expect(voice0().some((p) => p.id === inserted.id)).toBe(false) // вставленной точки больше нет

    // ЗАМОК (QA-I16). Сегодня падает: цель молча остаётся {0, 2} и называет БЫВШУЮ points[3] —
    // чужую точку; снимок формы показывает ЕЁ значения (у владельца: 3.87 соседки против 3.88
    // исчезнувшей). Здоровое поведение: точка исчезла — форма закрыта, протухшая селекция снята.
    const tgt = inspector.pointDialogTarget.value
    const under = tgt === null ? null : gtracks.getPoint({ voiceId: tgt.voiceId, pointIndex: tgt.pointIndex })
    expect(tgt === null || under?.id === inserted.id).toBe(true) // чужую точку называть нельзя
    expect(tgt).toBeNull() // точка исчезла -> цель закрыта (PTI-D1)
    expect(snapshot.value.form).toBeNull() // форма не показывает соседа
    expect(gtracks.selection.value).toBeNull() // протухшая селекция снята, кружок не на соседе
  }, 20_000)
})
