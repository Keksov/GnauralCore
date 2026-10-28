// ЗАМОК ET2.4 (план editor-tabs, ET-D2): ИНСПЕКТОР ТОЧКИ — ЦЕЛЬ ПРИНАДЛЕЖИТ ВКЛАДКЕ.
//
// Цель инспектора (`pointDialogTarget`: дорожка, голос, индекс, личность точки) имеет смысл только в
// модели своей вкладки. Что запирается на настоящих синглтонах (стор аудио + дорожки + инспектор, тот же
// харнесс, что у pn12-select-point-by-number.test.ts):
//   * цель, поставленная на вкладке A, на вкладке B не видна (null), а жесты инспектора (коммит формы,
//     «добавить точку справа», удаление, переход по номеру, отмена) в модель B ничего не пишут;
//   * при возврате на A цель снова видна и ПРОХОДИТ сверку личности (`resolveTargetIdentity`): она либо
//     указывает на ту же точку (тот же id под тем же индексом), либо закрыта — но не торчит на соседней.
//
// Реестр модулей у bun общий на прогон: пиния создаётся только если активной нет, пути свои, стаб `fetch`
// отдаёт фикстуру и подтверждает записи (правок здесь нет — модель не грязнится, автозапись молчит).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

import { useAudioStore } from '../stores/audio'
import { useSharedGtrackLanes } from './use-gtrack-lanes'
import { usePointInspector } from './use-point-inspector'

const A = 'C:/probe/et24-inspector-a.gnaural'
const B = 'C:/probe/et24-inspector-b.gnaural'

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
</gnaural>
`

function scheduleFixture(aBase: number): unknown {
  const segment = (aIndex: number, aStartSec: number, aEndSec: number): unknown => ({
    startSec: aStartSec,
    endSec: aEndSec,
    durationSec: aEndSec - aStartSec,
    baseFreqStart: aBase,
    baseFreqEnd: aBase,
    beatFreqHalfStart: 5 + aIndex,
    beatFreqHalfEnd: 6 + aIndex,
    volLStart: 1,
    volLEnd: 1,
    volRStart: 1,
    volREnd: 1,
  })
  return {
    title: 'probe',
    author: 'probe',
    description: 'et24 inspector by tab',
    totalTimeSec: 60,
    loopCount: 1,
    overallVolL: 1,
    overallVolR: 1,
    stereoSwap: false,
    voiceCount: 1,
    voices: [{
      id: 0,
      type: 'binaural',
      typeIndex: 0,
      description: 'alpha',
      hidden: false,
      muted: false,
      mono: false,
      color: null,
      audioFilePath: '',
      totalDurationSec: 60,
      entryCount: 2,
      entries: [segment(0, 0, 30), segment(1, 30, 60)],
    }],
  }
}

const originalFetch = globalThis.fetch
const originalInfo = console.info
const originalWarn = console.warn
const originalError = console.error
const json = (aBody: unknown, aStatus = 200): Response =>
  new Response(JSON.stringify(aBody), { status: aStatus, headers: { 'content-type': 'application/json' } })
/** Записи в файлы замка: правок здесь нет, значит и записей быть не должно. */
const savedOwn: string[] = []

beforeAll(() => {
  console.info = () => { /* синглтоны говорливы; проверки читают состояние, не текст */ }
  console.warn = () => { /* проекта у замка нет — открытие честно сообщает об этом */ }
  console.error = () => { /* то же: отказ открытия проекта — ответ стаба */ }
  globalThis.fetch = (async (aInput: unknown, aInit?: { method?: string; body?: string }) => {
    const url = typeof aInput === 'string' ? aInput : String((aInput as { url?: string })?.url ?? '')
    if (url.includes('/api/audio/editor/save')) {
      const req = JSON.parse(aInit?.body ?? '{}') as { path?: string }
      if (req.path === A || req.path === B) savedOwn.push(req.path)
      return json({ filePath: req.path ?? A, changed: true, modifiedAtMs: 1001, savedAt: '' })
    }
    if (url.includes('/api/audio/editor?')) return json({ filePath: A, content: DOC_XML, modifiedAtMs: 1000 })
    if (url.includes('/api/audio/schedule')) return json(scheduleFixture(url.includes(encodeURIComponent(B)) ? 300 : 200))
    // Проекта у замка нет — и это ОТВЕТ, а не обрыв (обрыв ушёл бы в повторы resilient-request, мимо стаба).
    if (url.includes('/api/projects')) return json({ error: 'et24-point-inspector-tab.test: project API absent' }, 404)
    throw new Error('et24-point-inspector-tab.test: network disabled')
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
  console.info = originalInfo
  console.warn = originalWarn
  console.error = originalError
})

const until = async (aCond: () => boolean, aMs = 6000): Promise<boolean> => {
  const deadline = Date.now() + aMs
  while (!aCond() && Date.now() < deadline) {
    await Bun.sleep(20)
    await nextTick()
  }
  await nextTick()
  return aCond()
}

describe('ET2.4: цель инспектора точки принадлежит вкладке', () => {
  test('цель A на вкладке B не видна и ничего не правит в модели B; вернулись на A — цель сверяется личностью', async () => {
    if (getActivePinia() === undefined) setActivePinia(createPinia())
    const audio = useAudioStore() as unknown as Record<string, unknown>
    const show = async (aPath: string): Promise<void> => {
      audio.selectedPath = aPath
      audio.selectedNode = { path: aPath, fileKind: 'gnaural', name: aPath.slice(aPath.lastIndexOf('/') + 1) }
      await (audio.loadGnauralSchedule as (aFile: string) => Promise<void>)(aPath)
    }
    const gtracks = useSharedGtrackLanes()
    const inspector = usePointInspector()

    await show(A)
    expect(await until(() => gtracks.getVoice(0)?.points[0]?.baseFreq === 200)).toBe(true)
    inspector.closeInspector()
    gtracks.clearSelection()
    await nextTick()

    // --- цель на вкладке A ------------------------------------------------------------------------
    const laneA = gtracks.lanes.value[0]!.id
    inspector.setTarget(laneA, { voiceId: 0, pointIndex: 1 })
    await nextTick()
    const pointIdA = gtracks.getVoice(0)!.points[1]!.id
    expect(inspector.pointDialogTarget.value).toMatchObject({ laneId: laneA, voiceId: 0, pointIndex: 1, pointId: pointIdA })
    expect(inspector.inspectorMode.value).toBe('single')

    // --- вкладка B: цели нет, жесты инспектора модель B не трогают -------------------------------
    await show(B)
    expect(await until(() => gtracks.getVoice(0)?.points[0]?.baseFreq === 300)).toBe(true)
    expect(inspector.pointDialogTarget.value).toBeNull()
    expect(inspector.inspectorMode.value).toBe('none')
    expect(inspector.pointDialogVoiceName.value).toBe('')
    const pointsOfB = (): string[] => gtracks.getVoice(0)!.points.map((aPoint) => `${aPoint.timeSec}:${aPoint.baseFreq}:${aPoint.beatFreqHalf}`)
    const pointsB = pointsOfB()
    inspector.commitForm({ timeSec: 5, baseFreq: 999, beatFreq: 8, volL: 0.5, volR: 0.5 })
    inspector.addPointToRight()
    inspector.deleteCurrentPointFromDialog()
    inspector.selectPointByNumber(1)
    inspector.undoWithFocus()
    inspector.redoWithFocus()
    await nextTick()
    expect(pointsOfB()).toEqual(pointsB)
    expect(gtracks.undoSteps.value.length).toBe(0)
    expect(gtracks.dirty.value).toBe(false)
    expect(inspector.pointDialogTarget.value).toBeNull()
    expect(gtracks.selection.value).toBeNull()

    // --- назад на A: слой построен заново (фаза 2, «Выгружать»), его точки получили новые личности, поэтому
    // цель, снова ставшая видимой, сверкой личности закрывается; в любом случае она не торчит на соседней.
    await show(A)
    expect(await until(() => gtracks.getVoice(0)?.points[0]?.baseFreq === 200)).toBe(true)
    await nextTick()
    const target = inspector.pointDialogTarget.value
    if (target !== null) {
      // Сверка личности отработала: id под индексом — тот, что штампован в цели.
      expect(target.pointId).toBe(gtracks.getVoice(target.voiceId)!.points[target.pointIndex]!.id)
    }
    expect(savedOwn).toEqual([]) // ничего не правили — ничего и не писалось

    inspector.closeInspector()
    gtracks.clearSelection()
    await nextTick()
    expect(inspector.pointDialogTarget.value).toBeNull()
  }, 20_000)
})
